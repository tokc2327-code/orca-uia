using System.Text.Json;
using System.Text.Json.Nodes;

namespace OrcaUia;

public partial class Engine
{
    internal static string DescribeJsonType(JsonNode? node)
    {
        if (node is null) return "null";
        if (node is JsonObject) return "object";
        if (node is JsonArray) return "array";
        return node.GetValueKind() switch
        {
            JsonValueKind.String => "string",
            JsonValueKind.Number => "number",
            JsonValueKind.True or JsonValueKind.False => "boolean",
            JsonValueKind.Null => "null",
            _ => "value"
        };
    }

    internal static string FormatFieldPath(string? prefix, string key) =>
        string.IsNullOrEmpty(prefix) ? key : $"{prefix}.{key}";

    internal static ToolError WrongTypeError(string path, string expectedType, JsonNode? actualNode, string? hint = null) =>
        new(
            "BAD_ARGS",
            $"Invalid parameter '{path}': expected {expectedType}, got {DescribeJsonType(actualNode)}.",
            hint ?? $"Pass a valid {expectedType} value for {path}.");

    internal static string? OptionalString(JsonObject a, string key, string? prefix = null)
    {
        if (!a.TryGetPropertyValue(key, out var node) || node is null) return null;
        if (node is JsonValue jv && jv.GetValueKind() == JsonValueKind.String && jv.TryGetValue<string>(out var value))
            return value;
        throw WrongTypeError(FormatFieldPath(prefix, key), "string", node);
    }

    internal static string OptionalStringOrDefault(JsonObject a, string key, string fallback, string? prefix = null) =>
        OptionalString(a, key, prefix) ?? fallback;

    internal static string RequiredString(JsonObject a, string key, string? missingHint = null, string? prefix = null)
    {
        var path = FormatFieldPath(prefix, key);
        if (!a.TryGetPropertyValue(key, out var node) || node is null)
            throw new ToolError("BAD_ARGS", $"The required {path} argument is missing.", missingHint ?? $"Pass a string value in {path}.");
        if (node is JsonValue jv && jv.GetValueKind() == JsonValueKind.String && jv.TryGetValue<string>(out var value))
            return value;
        throw WrongTypeError(path, "string", node, missingHint);
    }

    internal static string? OptionalNonEmptyFilter(JsonObject a, string key, string? prefix = null)
    {
        var value = OptionalString(a, key, prefix);
        if (value is not null && value.Length == 0)
        {
            var path = FormatFieldPath(prefix, key);
            throw new ToolError(
                "BAD_ARGS",
                $"Invalid parameter '{path}': expected non-empty string, got empty string.",
                $"Pass a non-empty substring in {path}, or omit {path} to skip filtering.");
        }
        return value;
    }

    internal static string RequiredNonEmptyFilter(JsonObject a, string key, string? missingHint = null, string? prefix = null)
    {
        var path = FormatFieldPath(prefix, key);
        var value = RequiredString(a, key, missingHint, prefix);
        if (value.Length == 0)
        {
            throw new ToolError(
                "BAD_ARGS",
                $"Invalid parameter '{path}': expected non-empty string, got empty string.",
                missingHint ?? $"Pass a non-empty substring in {path}.");
        }
        return value;
    }

    internal static int? OptionalInt(JsonObject a, string key, string? prefix = null)
    {
        if (!a.TryGetPropertyValue(key, out var node) || node is null) return null;
        var path = FormatFieldPath(prefix, key);
        if (node is JsonValue jv && jv.GetValueKind() == JsonValueKind.Number)
        {
            if (jv.TryGetValue<int>(out int intVal))
                return intVal;
            if (jv.TryGetValue<long>(out long longVal))
            {
                throw new ToolError(
                    "BAD_ARGS",
                    $"Invalid parameter '{path}': expected integer in range {int.MinValue}..{int.MaxValue}, got out-of-range integer {longVal}.",
                    $"Pass a 32-bit signed integer for {path}.");
            }
            throw new ToolError(
                "BAD_ARGS",
                $"Invalid parameter '{path}': expected integer, got non-integer number ({node.ToJsonString()}).",
                $"Pass a whole integer value for {path}.");
        }
        throw WrongTypeError(path, "integer", node);
    }

    internal static int OptionalIntOrDefault(JsonObject a, string key, int fallback, string? prefix = null) =>
        OptionalInt(a, key, prefix) ?? fallback;

    internal static int? OptionalPositiveInt(JsonObject a, string key, string? prefix = null)
    {
        var value = OptionalInt(a, key, prefix);
        if (value is int v && v < 1)
        {
            var path = FormatFieldPath(prefix, key);
            throw new ToolError(
                "BAD_ARGS",
                $"Invalid parameter '{path}': expected positive integer (>= 1), got {v}.",
                $"Pass a positive integer (>= 1) for {path}, or omit {path} to use the default.");
        }
        return value;
    }

    internal static int OptionalPositiveIntOrDefault(JsonObject a, string key, int fallback, string? prefix = null) =>
        OptionalPositiveInt(a, key, prefix) ?? fallback;

    internal static string? OptionalForegroundPolicy(JsonObject a, bool allowIdle, string? prefix = null)
    {
        var value = OptionalString(a, "foreground_policy", prefix);
        if (value is null) return null;
        if (value == "allow" || value == "forbid" || (allowIdle && value == "allow_on_idle"))
            return value;

        var path = FormatFieldPath(prefix, "foreground_policy");
        var allowed = allowIdle ? "allow, allow_on_idle, or forbid" : "allow or forbid";
        throw new ToolError(
            "BAD_ARGS",
            $"Invalid parameter '{path}': unsupported value '{value}'; expected {allowed}.",
            $"Set {path} to {allowed}.");
    }

    internal static bool? OptionalBool(JsonObject a, string key, string? prefix = null)
    {
        if (!a.TryGetPropertyValue(key, out var node) || node is null) return null;
        if (node is JsonValue jv)
        {
            var kind = jv.GetValueKind();
            if ((kind == JsonValueKind.True || kind == JsonValueKind.False) && jv.TryGetValue<bool>(out bool value))
                return value;
        }
        throw WrongTypeError(FormatFieldPath(prefix, key), "boolean", node, $"Pass true or false for {FormatFieldPath(prefix, key)}.");
    }

    internal static bool OptionalBoolOrDefault(JsonObject a, string key, bool fallback, string? prefix = null) =>
        OptionalBool(a, key, prefix) ?? fallback;

    internal static JsonObject? OptionalObject(JsonObject a, string key, string? prefix = null)
    {
        if (!a.TryGetPropertyValue(key, out var node) || node is null) return null;
        if (node is JsonObject obj) return obj;
        throw WrongTypeError(FormatFieldPath(prefix, key), "object", node);
    }

    internal static JsonArray? OptionalArray(JsonObject a, string key, string? prefix = null)
    {
        if (!a.TryGetPropertyValue(key, out var node) || node is null) return null;
        if (node is JsonArray arr) return arr;
        throw WrongTypeError(FormatFieldPath(prefix, key), "array", node);
    }

    internal static void RejectUnknownKeys(JsonObject obj, IReadOnlySet<string> allowed, string? prefix = null)
    {
        List<string>? unknownPaths = null;
        foreach (var kv in obj)
        {
            if (!allowed.Contains(kv.Key))
            {
                unknownPaths ??= new List<string>();
                unknownPaths.Add(FormatFieldPath(prefix, kv.Key));
            }
        }
        if (unknownPaths is { Count: > 0 })
        {
            var scope = string.IsNullOrEmpty(prefix) ? "arguments" : prefix;
            var allowedList = string.Join(", ", allowed.OrderBy(k => k, StringComparer.Ordinal));
            var label = unknownPaths.Count == 1 ? "parameter" : "parameters";
            throw new ToolError(
                "BAD_ARGS",
                $"Unknown {label} in {scope}: {string.Join(", ", unknownPaths)}. Allowed keys for {scope}: {allowedList}.",
                $"Remove unsupported {label} ({string.Join(", ", unknownPaths)}) and use only allowed keys for {scope}: {allowedList}.");
        }
    }
}
