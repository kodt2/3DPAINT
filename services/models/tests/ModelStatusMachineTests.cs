using ThreePaint.Models.Domain;
using ThreePaint.Models.Entities;
using Xunit;

namespace ThreePaint.Models.Tests;

/// <summary>
/// The status machine (ARCHITECTURE.md §5) must allow exactly the diagram's
/// transitions and reject everything else — including self-loops and the
/// terminal Ready state. This test covers the full 5×5 matrix, so a future
/// edit of the machine that accidentally allows (or forbids) a pair fails
/// here.
/// </summary>
public sealed class ModelStatusMachineTests
{
    private static readonly ModelStatus[] All = Enum.GetValues<ModelStatus>();

    private static readonly (ModelStatus From, ModelStatus To)[] AllowedPairs =
    [
        (ModelStatus.Pending, ModelStatus.Uploaded),
        (ModelStatus.Pending, ModelStatus.Failed),
        (ModelStatus.Uploaded, ModelStatus.Processing),
        (ModelStatus.Processing, ModelStatus.Ready),
        (ModelStatus.Processing, ModelStatus.Failed),
        (ModelStatus.Failed, ModelStatus.Uploaded),
        // Step 6.1 (ADR 0023, retry of a stuck Processing): a Processing model
        // that exceeded PROCESSING_STUCK_TIMEOUT_SECONDS may be re-queued, so
        // Processing → Uploaded is a legitimate transition now.
        (ModelStatus.Processing, ModelStatus.Uploaded),
        // Step 6.1: the event could not be queued (the publish transaction
        // failed), so the model is Failed instead of being stuck in Uploaded
        // forever — a state no endpoint could move out of.
        (ModelStatus.Uploaded, ModelStatus.Failed),
        // Step 6.5a (ADR 0010 §10): saving a painted texture version moves a
        // finished model back to Processing while its GLB is rebuilt.
        (ModelStatus.Ready, ModelStatus.Processing),
    ];

    public static TheoryData<ModelStatus, ModelStatus> AllowedPairsData()
    {
        var data = new TheoryData<ModelStatus, ModelStatus>();
        foreach (var (from, to) in AllowedPairs)
        {
            data.Add(from, to);
        }

        return data;
    }

    [Theory]
    [MemberData(nameof(AllowedPairsData))]
    public void AllowedTransitions_AreAllowed(ModelStatus from, ModelStatus to)
    {
        Assert.True(ModelStatusMachine.IsAllowed(from, to));
        ModelStatusMachine.ValidateTransition(from, to); // must not throw
    }

    [Theory]
    [MemberData(nameof(DisallowedPairsData))]
    public void DisallowedTransitions_Throw(ModelStatus from, ModelStatus to)
    {
        Assert.False(ModelStatusMachine.IsAllowed(from, to));

        var exception = Assert.Throws<InvalidModelStatusTransitionException>(
            () => ModelStatusMachine.ValidateTransition(from, to));

        Assert.Equal(from, exception.From);
        Assert.Equal(to, exception.To);
    }

    [Theory]
    [MemberData(nameof(AllowedPairsData))]
    public void AllowedTransitionsMatchTheArchitectureDiagram(ModelStatus from, ModelStatus to)
    {
        // The machine must expose exactly the transitions of ARCHITECTURE.md
        // §5, the 6.1 retry of a stuck Processing (ADR 0023) and the 6.5a paint
        // rebuild (ADR 0010) — no more and no less.
        Assert.Equal(9, ModelStatusMachine.AllowedTransitions.Count);
        Assert.Contains((from, to), ModelStatusMachine.AllowedTransitions);
    }

    [Fact]
    public void MatrixIsComplete_EveryPairIsEitherAllowedOrRejected()
    {
        var pairs = All.SelectMany(from => All.Select(to => (from, to)))
            .ToArray();
        Assert.Equal(All.Length * All.Length, pairs.Length); // 25 pairs

        foreach (var (from, to) in pairs)
        {
            var allowed = ModelStatusMachine.IsAllowed(from, to);
            var expected = AllowedPairs.Contains((from, to));
            Assert.True(expected == allowed, $"matrix disagreement for {from} -> {to}");
        }
    }

    [Fact]
    public void Ready_LeadsOnlyToThePaintRebuild()
    {
        // Ready stays terminal for the upload pipeline; the single exception is
        // the paint rebuild (ADR 0010 §10) — nothing else may leave Ready.
        foreach (var to in All)
        {
            Assert.Equal(
                to == ModelStatus.Processing,
                ModelStatusMachine.IsAllowed(ModelStatus.Ready, to));
        }
    }

    [Fact]
    public void MoveTo_AppliesAllowedTransitionAndUpdatesTimestamp()
    {
        var model = CreateModel();
        var before = model.updated_at;

        Thread.Sleep(10);
        model.MoveTo(ModelStatus.Uploaded);

        Assert.Equal(ModelStatus.Uploaded, model.status);
        Assert.True(model.updated_at >= before);
        Assert.Null(model.failure_code);
        Assert.Null(model.failure_reason);
    }

    [Fact]
    public void MoveTo_Failed_RequiresFailureReason()
    {
        var model = CreateModel(status: ModelStatus.Processing);

        Assert.Throws<ArgumentException>(
            () => model.MoveTo(ModelStatus.Failed, failureCode: "X", failureReason: null));
        Assert.Throws<ArgumentException>(
            () => model.MoveTo(ModelStatus.Failed, failureCode: "X", failureReason: "  "));

        // The state must not change when the reason is missing.
        Assert.Equal(ModelStatus.Processing, model.status);
        Assert.Null(model.failure_reason);
    }

    [Fact]
    public void MoveTo_Failed_StoresFailureAndRetry_ClearsIt()
    {
        var model = CreateModel(status: ModelStatus.Processing);

        model.MoveTo(ModelStatus.Failed, failureCode: "DecodeError", failureReason: "broken GLB");
        Assert.Equal(ModelStatus.Failed, model.status);
        Assert.Equal("DecodeError", model.failure_code);
        Assert.Equal("broken GLB", model.failure_reason);

        // The retry path (Failed → Uploaded) clears the failure fields.
        model.MoveTo(ModelStatus.Uploaded);
        Assert.Equal(ModelStatus.Uploaded, model.status);
        Assert.Null(model.failure_code);
        Assert.Null(model.failure_reason);
    }

    [Fact]
    public void MoveTo_DisallowedTransition_LeavesStateUntouched()
    {
        var model = CreateModel();
        var snapshot = (model.status, model.updated_at, model.failure_code, model.failure_reason);

        Assert.Throws<InvalidModelStatusTransitionException>(
            () => model.MoveTo(ModelStatus.Ready)); // Pending -> Ready is not allowed

        Assert.Equal(snapshot, (model.status, model.updated_at, model.failure_code, model.failure_reason));
    }

    /// <summary>Every (from, to) pair of the 5×5 matrix minus the allowed set.</summary>
    public static TheoryData<ModelStatus, ModelStatus> DisallowedPairsData()
    {
        var all = Enum.GetValues<ModelStatus>();
        var data = new TheoryData<ModelStatus, ModelStatus>();
        foreach (var from in all)
        {
            foreach (var to in all)
            {
                if (!AllowedPairs.Contains((from, to)))
                {
                    data.Add(from, to);
                }
            }
        }

        Assert.Equal(16, data.Count); // 25 pairs - 9 allowed
        return data;
    }

    private static Model CreateModel(ModelStatus status = ModelStatus.Pending) => new()
    {
        id = Guid.NewGuid(),
        owner_id = "0197aaaa-0000-7000-8000-000000000001",
        name = "m.glb",
        status = status,
        original_object_key = "owner/m.glb",
        original_file_name = "m.glb",
        content_type = "model/gltf-binary",
        size_bytes = 1,
        created_at = DateTime.UtcNow,
        updated_at = DateTime.UtcNow,
    };
}
