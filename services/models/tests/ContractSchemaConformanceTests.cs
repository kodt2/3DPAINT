using System.Reflection;
using System.Runtime.CompilerServices;
using System.Text.Json;
using System.Text.Json.Serialization;
using Xunit;
using ThreePaint.Contracts.Events;

namespace ThreePaint.Models.Tests;

/// <summary>
/// Permanent conformance test of the event contract (step 6.1, ADR 0023 §
/// API/события): <c>contracts/events/*.schema.json</c> is the source of truth
/// and <c>contracts/dotnet/Events/*.cs</c> must match it exactly — the same
/// property names, the same required set, compatible types — and every example
/// must deserialize into the record.
///
/// The test also pins the <c>MT-MessageType</c> routing header: MassTransit
/// resolves the .NET type of a RAW JSON message from it, so the value in
/// <c>contracts/events/message-types.json</c> (used by the Python publisher)
/// must equal the real CLR namespace + type name. Renaming a record or moving
/// it to another namespace breaks this test instead of the running pipeline.
/// </summary>
public sealed class ContractSchemaConformanceTests
{
    private static readonly JsonSerializerOptions JsonOpts = new(JsonSerializerDefaults.Web)
    {
        // The contract is strict: a typo in a property name must fail, not be
        // silently ignored (ADR 0023: strict schemas while Models and
        // Processing are released together).
        PropertyNameCaseInsensitive = false,
    };

    public static TheoryData<string> Schemas()
    {
        var data = new TheoryData<string>();
        foreach (var file in Directory.GetFiles(ContractsDirectory(), "*.schema.json"))
        {
            data.Add(Path.GetFileName(file));
        }

        return data;
    }

    [Theory]
    [MemberData(nameof(Schemas))]
    public void Schema_matches_the_record_exactly(string schemaFile)
    {
        using var schema = ReadJson(Path.Combine(ContractsDirectory(), schemaFile));
        var title = schema.RootElement.GetProperty("title").GetString()!;
        var record = FindRecord(title);

        var schemaProperties = schema.RootElement.GetProperty("properties");
        var schemaNames = schemaProperties.EnumerateObject().Select(p => p.Name).ToArray();
        var schemaRequired = schema.RootElement.GetProperty("required").EnumerateArray()
            .Select(e => e.GetString()!).ToArray();

        var members = ConstructorMembers(record);
        var memberNames = members.Keys.ToArray();

        // Same property set, no more, no less.
        Assert.True(
            schemaNames.OrderBy(n => n).SequenceEqual(memberNames.OrderBy(n => n)),
            $"{title}: schema=[{string.Join(",", schemaNames.OrderBy(n => n))}] "
            + $"record=[{string.Join(",", memberNames.OrderBy(n => n))}]");

        // required == the non-nullable members of the record.
        var expectedRequired = members
            .Where(m => m.Value.Required)
            .Select(m => m.Key)
            .OrderBy(n => n);
        Assert.Equal(schemaRequired.OrderBy(n => n), expectedRequired);

        // Types.
        foreach (var (name, member) in members)
        {
            var property = schemaProperties.GetProperty(name);
            Assert.True(
                SchemaTypeMatches(property, member.Type),
                $"{title}.{name}: schema {property.GetRawText()} does not describe {member.Type.Name}");
        }
    }

    [Theory]
    [MemberData(nameof(Schemas))]
    public void Example_deserializes_into_the_record(string schemaFile)
    {
        using var schema = ReadJson(Path.Combine(ContractsDirectory(), schemaFile));
        var title = schema.RootElement.GetProperty("title").GetString()!;
        var record = FindRecord(title);
        var examplePath = Path.Combine(
            ContractsDirectory(), "examples", schemaFile.Replace(".schema.json", ".json"));
        Assert.True(File.Exists(examplePath), $"missing example for {title}: {examplePath}");

        using var example = ReadJson(examplePath);

        // Backward compatibility: an example (e.g. a 6.1 producer without optional
        // fields like hasUv) may omit optional properties, while unknown keys fail.
        var members = ConstructorMembers(record);
        var requiredKeys = members.Where(m => m.Value.Required).Select(m => m.Key).ToHashSet();
        var exampleNames = example.RootElement.EnumerateObject().Select(p => p.Name).ToArray();
        Assert.All(exampleNames, n => Assert.Contains(n, members.Keys));
        Assert.All(requiredKeys, req => Assert.Contains(req, exampleNames));

        // Missing required values throw on construction; wrong types too.
        var deserialized = JsonSerializer.Deserialize(example.RootElement.GetRawText(), record, JsonOpts);
        Assert.NotNull(deserialized);

        // Round-trip: every key present in the example is emitted with the exact wire name.
        var roundTripped = JsonSerializer.Serialize(deserialized, record, JsonOpts);
        using var roundTrip = JsonDocument.Parse(roundTripped);
        var roundTripNames = roundTrip.RootElement.EnumerateObject().Select(p => p.Name).ToHashSet();
        Assert.All(exampleNames, n => Assert.Contains(n, roundTripNames));
    }

    [Fact]
    public void Message_type_header_values_match_the_clr_namespace()
    {
        var path = Path.Combine(ContractsDirectory(), "message-types.json");
        using var document = ReadJson(path);
        var events = document.RootElement.GetProperty("events");

        // Every published event of the contract is listed exactly once.
        var published = new[]
        {
            typeof(ModelUploaded),
            typeof(ModelProcessed),
            typeof(ModelProcessingFailed),
            typeof(TextureUpdated),
            typeof(AtlasRequested),
            typeof(AtlasReady),
            typeof(AtlasFailed),
        };
        var listed = events.EnumerateObject().Select(p => p.Name).OrderBy(n => n).ToArray();
        Assert.Equal(published.Select(t => t.Name).OrderBy(n => n).ToArray(), listed);

        foreach (var type in published)
        {
            // This is what MassTransit computes for a raw deserializer, and
            // what the Python publisher must send in MT-MessageType.
            var expected = $"urn:message:{type.Namespace}:{type.Name}";
            Assert.Equal(expected, events.GetProperty(type.Name).GetString());
        }
    }

    [Fact]
    public void Non_retryable_failure_codes_match_the_contract()
    {
        var path = Path.Combine(ContractsDirectory(), "failure-codes.json");
        using var document = ReadJson(path);
        var contractNonRetryable = document.RootElement.GetProperty("codes")
            .EnumerateObject()
            .Where(p => !p.Value.GetProperty("retryable").GetBoolean())
            .Select(p => p.Name)
            .OrderBy(n => n)
            .ToArray();

        Assert.Equal(
            contractNonRetryable,
            ThreePaint.Models.Services.ModelRetryService.NonRetryableCodes.OrderBy(n => n).ToArray());
    }

    // ---------------------------------------------------------------------

    /// <summary>Walks up from the test binaries to the repository's contracts folder.</summary>
    private static string ContractsDirectory()
    {
        var directory = new DirectoryInfo(AppContext.BaseDirectory);
        while (directory is not null)
        {
            var candidate = Path.Combine(directory.FullName, "contracts", "events");
            if (Directory.Exists(candidate))
            {
                return candidate;
            }

            directory = directory.Parent;
        }

        throw new DirectoryNotFoundException(
            $"contracts/events not found above {AppContext.BaseDirectory}");
    }

    private static Type FindRecord(string title)
    {
        var type = typeof(ModelUploaded).Assembly.GetTypes()
            .SingleOrDefault(t => t.Name == title && t.Namespace == typeof(ModelUploaded).Namespace);
        Assert.NotNull(type);
        return type!;
    }

    /// <summary>Wire name → (CLR type, is required) of the record's properties.</summary>
    private static Dictionary<string, (Type Type, bool Required)> ConstructorMembers(Type record)
    {
        var constructor = record.GetConstructors().Single();
        return constructor.GetParameters().ToDictionary(
            parameter => WireName(record, parameter),
            parameter => (parameter.ParameterType, IsRequired(parameter)));
    }

    /// <summary>
    /// A property is required unless it is nullable: a non-nullable value type
    /// without <see cref="Nullable{T}"/>, or a reference type the nullable
    /// annotations mark as not-null. Services models turn nullable reference
    /// types on, so the annotation is reliable.
    /// </summary>
    private static bool IsRequired(ParameterInfo parameter)
    {
        var type = parameter.ParameterType;
        if (type.IsValueType)
        {
            return Nullable.GetUnderlyingType(type) is null;
        }

        return new NullabilityInfoContext().Create(parameter).ReadState == NullabilityState.NotNull;
    }

    /// <summary>
    /// The wire name of a record member. The attributes are declared with the
    /// <c>property:</c> target, so they live on the generated property, not on
    /// the constructor parameter.
    /// </summary>
    private static string WireName(Type record, ParameterInfo parameter)
    {
        var property = record.GetProperty(parameter.Name!)
                       ?? throw new InvalidOperationException($"{record.Name}.{parameter.Name} is not a property");
        var json = property.GetCustomAttribute<JsonPropertyNameAttribute>();
        Assert.NotNull(json);
        return json!.Name;
    }

    private static bool SchemaTypeMatches(JsonElement property, Type type)
    {
        var typeEl = property.GetProperty("type");
        string? schemaType;
        var allowsNull = false;
        if (typeEl.ValueKind == JsonValueKind.Array)
        {
            var types = typeEl.EnumerateArray().Select(e => e.GetString()!).ToArray();
            allowsNull = types.Contains("null");
            schemaType = types.FirstOrDefault(t => t != "null");
        }
        else
        {
            schemaType = typeEl.GetString();
        }

        var underlying = Nullable.GetUnderlyingType(type);
        if (underlying is not null)
        {
            if (!allowsNull) return false;
            type = underlying;
        }
        else if (allowsNull && type.IsValueType)
        {
            return false;
        }

        var format = property.TryGetProperty("format", out var f) ? f.GetString() : null;

        return schemaType switch
        {
            "string" => format switch
            {
                "uuid" => type == typeof(Guid),
                "date-time" => type == typeof(DateTimeOffset) || type == typeof(DateTime),
                _ => type == typeof(string),
            },
            "integer" => type == typeof(int) || type == typeof(long),
            "number" => type == typeof(double) || type == typeof(float) || type == typeof(decimal),
            "boolean" => type == typeof(bool),
            // `IReadOnlyList<T>` is how the event records expose collections
            // (step 6.5c-3 TextureUpdated.targets): accept any generic list, not
            // only arrays, and compare the item type.
            "array" => (type.IsArray || (type.IsGenericType
                            && type.GetGenericTypeDefinition() == typeof(IReadOnlyList<>)
                            || type.IsGenericType
                            && type.GetGenericTypeDefinition() == typeof(List<>)))
                       && property.TryGetProperty("items", out var items)
                       && SchemaTypeMatches(items, type.IsArray ? type.GetElementType()! : type.GetGenericArguments()[0]),
            "object" => MatchesObject(property, type),
            _ => false,
        };
    }

    /// <summary>The only nested object of the contract is BoundingBox {min,max}.</summary>
    private static bool MatchesObject(JsonElement property, Type type)
    {
        if (!property.TryGetProperty("properties", out var properties))
        {
            return false;
        }

        var members = ConstructorMembers(type);
        var names = properties.EnumerateObject().Select(p => p.Name).OrderBy(n => n);
        return names.SequenceEqual(members.Keys.OrderBy(n => n))
               && members.All(m => SchemaTypeMatches(properties.GetProperty(m.Key), m.Value.Type));
    }

    private static JsonDocument ReadJson(string path)
        => JsonDocument.Parse(File.ReadAllText(path));
}
