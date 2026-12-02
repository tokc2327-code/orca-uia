// Minimal MCP server over stdio (JSON-RPC 2.0, newline-delimited). No MCP SDK dependency.
// UIA3 requires an STA thread, so the Engine lives on one; that same thread owns a Win32
// message queue which we pump between requests (see Pump below). Some COM/UIA calls post
// messages back to the calling apartment and will time out if nobody pumps them.
using System.Collections.Concurrent;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using OrcaUia;

var queue = new BlockingCollection<string?>();

var worker = new Thread(() => Run(queue));
worker.SetApartmentState(ApartmentState.STA);
worker.Start();

// Reader thread (this one) does nothing but feed lines in, so a slow tool call never
// blocks the pipe and the client can always write.
var stdin = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
string? line;
while ((line = stdin.ReadLine()) != null) queue.Add(line);
queue.Add(null);
worker.Join();

static void Run(BlockingCollection<string?> queue)
{
    // Touching the queue once here is what materialises this thread's Win32 message queue
    // before any COM object is created on it.
    Pump.Drain();

    using var engine = new Engine();
    var serverVersion = Assembly.GetExecutingAssembly()
        .GetCustomAttribute<AssemblyInformationalVersionAttribute>()!.InformationalVersion;
    var stdout = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true };

    while (true)
    {
        Pump.Drain();
        engine.EventsTick();
        if (!queue.TryTake(out var raw, 10))
        {
            if (queue.IsCompleted) { Pump.Drain(); break; }
            continue;
        }
        if (raw == null) break;
        if (string.IsNullOrWhiteSpace(raw)) continue;

        JsonNode? req;
        try { req = JsonNode.Parse(raw); } catch { continue; }
        if (req is not JsonObject reqObj) continue;

        var id = reqObj["id"];
        if (id == null) continue; // notifications (e.g. notifications/initialized): no reply

        JsonNode? result = null;
        JsonObject? error = null;
        try
        {
            string method = "";
            if (reqObj.TryGetPropertyValue("method", out var methodNode) && methodNode is not null)
            {
                if (methodNode is JsonValue mv && mv.GetValueKind() == JsonValueKind.String && mv.TryGetValue<string>(out var m))
                    method = m;
                else
                    error = new JsonObject { ["code"] = -32600, ["message"] = "Invalid Request: 'method' must be a string." };
            }

            if (error == null)
            {
                switch (method)
                {
                    case "initialize":
                    {
                        var negotiatedProtocol = "2025-03-26";
                        if (reqObj.TryGetPropertyValue("params", out var initParamsNode) && initParamsNode is not null)
                        {
                            if (initParamsNode is not JsonObject initParams)
                            {
                                error = new JsonObject { ["code"] = -32602, ["message"] = "Invalid params: expected object." };
                                break;
                            }
                            if (initParams.TryGetPropertyValue("protocolVersion", out var protoNode) && protoNode is not null)
                            {
                                if (protoNode is JsonValue pv && pv.GetValueKind() == JsonValueKind.String && pv.TryGetValue<string>(out var pvStr))
                                    negotiatedProtocol = pvStr;
                                else
                                {
                                    error = new JsonObject { ["code"] = -32602, ["message"] = "Invalid params: 'protocolVersion' must be a string." };
                                    break;
                                }
                            }
                        }
                        engine.NegotiatedProtocolVersion = negotiatedProtocol;
                        result = new JsonObject
                        {
                            ["protocolVersion"] = negotiatedProtocol,
                            ["capabilities"] = new JsonObject { ["tools"] = new JsonObject() },
                            ["serverInfo"] = new JsonObject { ["name"] = "orca-uia", ["version"] = serverVersion }
                        };
                        break;
                    }
                    case "ping":
                        result = new JsonObject();
                        break;
                    case "tools/list":
                        result = new JsonObject { ["tools"] = Tools.Definitions() };
                        break;
                    case "tools/call":
                    {
                        if (!reqObj.TryGetPropertyValue("params", out var paramsNode) || paramsNode is null)
                        {
                            Pump.Drain();
                            result = CallTool(engine, "", new JsonObject());
                            Pump.Drain();
                            break;
                        }
                        if (paramsNode is not JsonObject paramsObj)
                        {
                            error = new JsonObject { ["code"] = -32602, ["message"] = "Invalid params: expected 'params' to be a JSON object." };
                            break;
                        }
                        string name = "";
                        ToolError? preError = null;
                        if (paramsObj.TryGetPropertyValue("name", out var nameNode) && nameNode is not null)
                        {
                            if (nameNode is JsonValue nv && nv.GetValueKind() == JsonValueKind.String && nv.TryGetValue<string>(out var parsedName))
                                name = parsedName;
                            else
                                preError = Engine.WrongTypeError("name", "string", nameNode, "Pass the tool name as a string in params.name.");
                        }
                        JsonObject? args = null;
                        if (preError is null)
                        {
                            if (!paramsObj.TryGetPropertyValue("arguments", out var argsNode))
                            {
                                args = new JsonObject();
                            }
                            else if (argsNode is JsonObject argsObj)
                            {
                                args = argsObj;
                            }
                            else
                            {
                                preError = Engine.WrongTypeError("arguments", "object", argsNode,
                                    "Pass tool arguments as a JSON object in params.arguments, or omit arguments when no parameters are needed.");
                            }
                        }
                        // Pump on both sides of a call: messages that piled up while the previous
                        // tool was running get dispatched, and anything the call itself posted is
                        // drained before the next one starts.
                        Pump.Drain();
                        result = preError is not null ? FormatToolError(preError) : CallTool(engine, name, args!);
                        Pump.Drain();
                        break;
                    }
                    default:
                        error = new JsonObject { ["code"] = -32601, ["message"] = "method not found: " + method };
                        break;
                }
            }
        }
        catch (Exception ex)
        {
            error = new JsonObject { ["code"] = -32603, ["message"] = ex.Message };
        }

        var resp = new JsonObject { ["jsonrpc"] = "2.0", ["id"] = id.DeepClone() };
        if (error != null) resp["error"] = error; else resp["result"] = result;
        stdout.WriteLine(resp.ToJsonString());
    }

    stdout.Flush();
}

static JsonNode FormatToolError(ToolError te)
{
    // Structured, machine-readable failure so the agent can pick a recovery action.
    var errObj = new JsonObject
    {
        ["error"] = te.Code,
        ["message"] = te.Message,
        ["hint"] = te.Hint
    };
    if (te.Details != null)
    {
        foreach (var kv in te.Details)
        {
            if (!errObj.ContainsKey(kv.Key))
                errObj[kv.Key] = kv.Value?.DeepClone();
        }
    }
    return Wrap(errObj.ToJsonString(), true, te.Details != null ? errObj.DeepClone() : null);
}

static JsonNode CallTool(Engine engine, string name, JsonObject args)
{
    try
    {
        var output = engine.DispatchWithMeta(name, args);
        return Wrap(output.Text, false, output.StructuredContent);
    }
    catch (ToolError te)
    {
        return FormatToolError(te);
    }
    catch (Exception ex)
    {
        return Wrap(JsonSerializer.Serialize(new { error = "INTERNAL", message = ex.Message }), true);
    }
}

static JsonNode Wrap(string text, bool isError, JsonNode? structuredContent = null)
{
    var res = new JsonObject
    {
        ["content"] = new JsonArray(new JsonObject { ["type"] = "text", ["text"] = text }),
        ["isError"] = isError
    };
    if (structuredContent != null) res["structuredContent"] = structuredContent;
    return res;
}

// Win32 message pump for the STA thread. UIA/COM deliver cross-apartment calls as posted
// window messages; without a pump those calls sit in the queue until a timeout fires.
static class Pump
{
    [StructLayout(LayoutKind.Sequential)]
    private struct MSG
    {
        public IntPtr hwnd;
        public uint message;
        public IntPtr wParam;
        public IntPtr lParam;
        public uint time;
        public int ptX;
        public int ptY;
        public uint lPrivate;
    }

    private const uint PM_REMOVE = 0x0001;

    [DllImport("user32.dll")]
    private static extern bool PeekMessage(out MSG msg, IntPtr hWnd, uint min, uint max, uint remove);

    [DllImport("user32.dll")]
    private static extern bool TranslateMessage(ref MSG msg);

    [DllImport("user32.dll")]
    private static extern IntPtr DispatchMessage(ref MSG msg);

    /// <summary>Dispatch everything currently queued. Must be called on the owning thread.</summary>
    public static void Drain()
    {
        while (PeekMessage(out var msg, IntPtr.Zero, 0, 0, PM_REMOVE))
        {
            TranslateMessage(ref msg);
            DispatchMessage(ref msg);
        }
    }
}
