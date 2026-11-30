//! The setting of the answer backends, the probe's report, a table's placement, and the line for the card without
//! resizable BAR. None of this needs a GPU: where one is needed the adapter request is made to return none.

mod common;

use common::*;
use ipir_sp_client::profile::RING;
use ipir_sp_core::probe::{resizable_bar_hint, BackendState, Testing, NVIDIA_VENDOR};
use ipir_sp_core::{Backends, ErrorKind, Settings, Table};

fn setting(order: &[&str], no_adapter: bool) -> Settings {
    Settings {
        order: Some(order.iter().map(|s| s.to_string()).collect()),
        testing: Testing {
            no_adapter,
            ..Testing::default()
        },
        ..Settings::default()
    }
}

fn state(backends: &Backends, name: &str) -> BackendState {
    backends.report().backend(name).unwrap().state
}

#[test]
fn a_setting_names_known_backends_once() {
    for (order, text) in [
        (
            vec![],
            "lists at least one backend (cuda, metal, wgpu, cpu)",
        ),
        (
            vec!["abacus"],
            "names no answer backend \"abacus\": it may list cuda, metal, wgpu and cpu",
        ),
        (vec!["cpu", "wgpu", "cpu"], "lists cpu twice"),
        (vec!["metal", "cpu", "metal"], "lists metal twice"),
    ] {
        let error = Backends::probe(setting(&order, true)).err().unwrap();
        assert_eq!(error.kind(), ErrorKind::Invalid);
        assert!(error.message().contains(text), "{error}");
    }
    let error = Backends::probe(Settings {
        memory_budget: Some(0),
        ..Settings::default()
    })
    .err()
    .unwrap();
    assert_eq!(error.kind(), ErrorKind::Invalid);
}

#[test]
fn the_default_setting_tries_cuda_then_metal_then_wgpu_then_the_cpu() {
    let backends = probed();
    let report = backends.report();
    assert_eq!(report.order, ["cuda", "metal", "wgpu", "cpu"]);
    let names: Vec<&str> = report.backends.iter().map(|b| b.name.as_str()).collect();
    assert_eq!(names, ["cuda", "metal", "wgpu", "cpu"]);
    assert_eq!(state(backends, "cuda"), BackendState::NotBuilt);
    let metal = report.backend("metal").unwrap();
    assert_eq!(metal.state, BackendState::NotBuilt);
    assert_eq!(
        metal.reason.as_deref(),
        Some("this add-on has no Metal backend")
    );
    assert!(metal.adapter.is_none() && metal.probe_ms.is_none());
    // A backend that is not built is no warning: the default list names both native backends on every host. (The
    // warning of a `wgpu` that found no adapter names the APIs it tried, Metal among them, so only a warning's subject
    // is read.)
    assert!(!report
        .warnings
        .iter()
        .any(|w| w.starts_with("the metal answer backend")
            || w.starts_with("the cuda answer backend")));
    let wgpu = report.backend("wgpu").unwrap();
    match wgpu.state {
        BackendState::Picked => {
            assert_eq!(report.picked.as_deref(), Some("wgpu"));
            assert_eq!(state(backends, "cpu"), BackendState::Usable);
            assert!(wgpu.adapter.is_some() && wgpu.limits.is_some() && wgpu.probe_ms.is_some());
            eprintln!(
                "wgpu picked on {}, probed in {:.0} ms, limits {:?}",
                wgpu.adapter.as_deref().unwrap(),
                wgpu.probe_ms.unwrap(),
                wgpu.limits.unwrap()
            );
        }
        other => {
            // A host without a GPU (CI's), or a build without the feature: the CPU is picked.
            assert!(
                matches!(other, BackendState::Failed | BackendState::NotBuilt),
                "{other:?}"
            );
            assert!(wgpu.reason.is_some());
            assert_eq!(report.picked.as_deref(), Some("cpu"));
            eprintln!(
                "wgpu is {}: {}",
                other.name(),
                wgpu.reason.as_deref().unwrap()
            );
        }
    }
    assert!(report.log[0].starts_with("IPIR+SP answers are made by the "));
}

#[test]
fn a_forced_cpu_opens_no_device() {
    let backends = Backends::probe(setting(&["cpu"], false)).unwrap();
    assert_eq!(backends.picked(), Some("cpu"));
    for name in ["cuda", "metal", "wgpu"] {
        assert_eq!(state(&backends, name), BackendState::NotListed, "{name}");
    }
    assert!(backends.report().backend("wgpu").unwrap().adapter.is_none());
    assert_eq!(
        backends.report().log,
        ["IPIR+SP answers are made by the cpu backend (setting cpu)"]
    );
    let placement = backends.placement(None).unwrap();
    assert_eq!(placement.len(), 1);
    assert_eq!(placement[0].name(), "cpu");
    assert!(backends.report().warnings.is_empty());
}

#[test]
fn without_an_adapter_wgpu_fails_its_probe_and_the_cpu_answers() {
    let rows = 2048;
    let cells = cells(rows, RING, 7);
    let backends = Backends::probe(setting(&["wgpu", "cpu"], true)).unwrap();
    assert_eq!(backends.picked(), Some("cpu"));
    let wgpu = backends.report().backend("wgpu").unwrap();
    if cfg!(feature = "wgpu") {
        assert_eq!(wgpu.state, BackendState::Failed);
        assert!(wgpu.reason.as_deref().unwrap().contains("no GPU adapter"));
        assert!(backends.report().warnings[0].contains("wgpu answer backend failed its probe"));
    } else {
        assert_eq!(wgpu.state, BackendState::NotBuilt);
    }
    let (table, _) = Table::build_placed(
        rows,
        1,
        blocks(rows, &cells),
        &backends.placement(None).unwrap(),
    )
    .unwrap();
    assert_eq!(table.backend(), "cpu");
    let (call, picked) = call_of(rows, 32, 1);
    let answers = table.respond(&call).unwrap();
    assert_eq!(
        answers.bytes,
        upstream_answers(&upstream(rows, &cells), &call)
    );
    assert_decodes_picked(
        rows,
        &cells,
        &table.published_masks(),
        &answers.bytes,
        &picked,
    );
}

#[test]
fn a_list_naming_metal_probes_it_as_not_built_and_goes_on_to_the_next() {
    let backends = Backends::probe(setting(&["metal", "cpu"], true)).unwrap();
    assert_eq!(backends.picked(), Some("cpu"));
    let report = backends.report();
    assert_eq!(report.order, ["metal", "cpu"]);
    assert_eq!(state(&backends, "metal"), BackendState::NotBuilt);
    assert_eq!(state(&backends, "cuda"), BackendState::NotListed);
    assert_eq!(state(&backends, "wgpu"), BackendState::NotListed);
    assert_eq!(
        report.log[0],
        "IPIR+SP answers are made by the cpu backend (setting metal,cpu)"
    );
    assert!(report.warnings.is_empty());
    assert_eq!(
        report.summary(),
        "cuda: not-listed (not in the answer backends' setting); \
         metal: not-built (this add-on has no Metal backend); \
         wgpu: not-listed (not in the answer backends' setting); \
         cpu: picked (answers on this machine's cores)"
    );
    let metal = backends.placement(Some("metal")).err().unwrap();
    assert_eq!(metal.kind(), ErrorKind::Invalid);
    assert!(
        metal.message().contains(
            "\"metal\" is not usable in this process: not-built (this add-on has no Metal backend)"
        ),
        "{metal}"
    );
}

#[test]
fn a_setting_without_the_cpu_where_nothing_passes_has_no_backend() {
    for order in [
        vec!["wgpu"],
        vec!["cuda"],
        vec!["metal"],
        vec!["cuda", "wgpu"],
        vec!["cuda", "metal", "wgpu"],
    ] {
        let backends = Backends::probe(setting(&order, true)).unwrap();
        assert_eq!(backends.picked(), None);
        assert!(backends.report().log[0].starts_with("no IPIR+SP answer backend of the setting"));
        let error = backends.placement(None).err().unwrap();
        assert_eq!(error.kind(), ErrorKind::Unavailable);
        assert!(error.message().contains("passed its probe"), "{error}");
        assert!(
            error.message().contains("cuda: ") && error.message().contains("metal: "),
            "the report is in the message: {error}"
        );
        assert!(
            error
                .message()
                .contains(&format!("of the setting {} passed", order.join(","))),
            "{error}"
        );
    }
}

#[test]
fn a_build_names_a_backend_that_passed() {
    let backends = Backends::probe(setting(&["cuda", "metal", "wgpu", "cpu"], true)).unwrap();
    let unknown = backends.placement(Some("abacus")).err().unwrap();
    assert_eq!(unknown.kind(), ErrorKind::Invalid);
    assert!(
        unknown
            .message()
            .contains("no answer backend \"abacus\"; it knows cuda, metal, wgpu, cpu"),
        "{unknown}"
    );
    let cuda = backends.placement(Some("cuda")).err().unwrap();
    assert!(
        cuda.message()
            .contains("not usable in this process: not-built"),
        "{cuda}"
    );
    assert_eq!(backends.placement(Some("cpu")).unwrap().len(), 1);
}

#[cfg(feature = "wgpu")]
#[test]
fn a_device_that_refuses_a_buffer_fails_the_probe_and_the_next_backend_answers() {
    if gpu_or_skip().is_none() {
        return;
    }
    // A device that refuses buffers above 16 MiB: the probe's table needs one of 32 MiB for its compiled matrix.
    let limit: u64 = 16 << 20;
    let backends = Backends::probe(test_settings(Settings {
        testing: Testing {
            device_buffer_bytes: Some(limit),
            ..Testing::default()
        },
        ..Settings::default()
    }))
    .unwrap();
    let report = backends.report();
    let wgpu = report.backend("wgpu").unwrap();
    assert_eq!(wgpu.state, BackendState::Failed);
    let reason = wgpu.reason.clone().unwrap_or_default();
    assert!(
        reason.contains(&limit.to_string()) && !reason.contains("panicked"),
        "{reason}"
    );
    assert_eq!(backends.picked(), Some("cpu"));
    let rows = 2048;
    let cells = cells(rows, RING, 441);
    let (table, _) = Table::build_placed(
        rows,
        1,
        blocks(rows, &cells),
        &backends.placement(None).unwrap(),
    )
    .unwrap();
    assert_eq!(table.backend(), "cpu");
    let (call, _) = call_of(rows, 2, 440);
    assert_eq!(
        table.respond(&call).unwrap().bytes,
        upstream_answers(&upstream(rows, &cells), &call)
    );
}

#[test]
fn the_line_for_a_card_without_resizable_bar() {
    let refused = "Out of memory: Not enough memory left (budget)";
    let hint = resizable_bar_hint(NVIDIA_VENDOR, "Vulkan", refused).unwrap();
    for part in [
        "resizable BAR is likely off",
        "nvidia-smi -q -d MEMORY",
        "BAR1",
        "cuda backend does not have this problem",
        "VK_EXT_memory_budget",
        "tools/hide-memory-budget-layer/",
        "neither ships nor loads it",
        refused,
    ] {
        assert!(hint.contains(part), "{part}: {hint}");
    }
    // Another vendor, another API, or another error: nothing to say about BAR.
    assert_eq!(resizable_bar_hint(0x1002, "Vulkan", refused), None);
    assert_eq!(resizable_bar_hint(NVIDIA_VENDOR, "Metal", refused), None);
    assert_eq!(
        resizable_bar_hint(
            NVIDIA_VENDOR,
            "Vulkan",
            "Validation error: binding too small"
        ),
        None
    );
}
