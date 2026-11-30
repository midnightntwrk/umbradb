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

/// Why this build reports `metal` as not built, where it does: off macOS the backend does not exist; on macOS the
/// build left the feature out.
fn metal_not_built() -> &'static str {
    if cfg!(target_os = "macos") {
        "this add-on was built without the Cargo feature `metal`"
    } else {
        "this add-on has no Metal backend"
    }
}

/// The native backends this build does not have, with the reason the probe gives: `cuda` without its feature (`cuda-13`
/// or `cuda-12`), and `metal` off macOS (or without its feature).
fn not_built() -> Vec<(&'static str, &'static str)> {
    let mut absent = Vec::new();
    if !ipir_sp_core::backends().contains(&"cuda") {
        absent.push((
            "cuda",
            "this add-on was built without the Cargo feature `cuda-13` or `cuda-12`",
        ));
    }
    if !ipir_sp_core::backends().contains(&"metal") {
        absent.push(("metal", metal_not_built()));
    }
    absent
}

#[test]
fn the_default_setting_tries_cuda_then_metal_then_wgpu_then_the_cpu() {
    let backends = probed();
    let report = backends.report();
    assert_eq!(report.order, ["cuda", "metal", "wgpu", "cpu"]);
    let names: Vec<&str> = report.backends.iter().map(|b| b.name.as_str()).collect();
    assert_eq!(names, ["cuda", "metal", "wgpu", "cpu"]);
    // A native backend this build does not have is not built, and no warning: the default list names both native
    // backends on every host. (The warning of a `wgpu` that found no adapter names the APIs it tried, Metal among
    // them, so only a warning's subject is read.)
    for (name, reason) in not_built() {
        let native = report.backend(name).unwrap();
        assert_eq!(native.state, BackendState::NotBuilt, "{name}");
        assert_eq!(native.reason.as_deref(), Some(reason));
        assert!(native.adapter.is_none() && native.probe_ms.is_none());
        assert!(!report
            .warnings
            .iter()
            .any(|w| w.starts_with(&format!("the {name} answer backend"))));
    }
    // Each device backend this build has is probed in the setting's order; the first that passed is picked, the CPU
    // otherwise (a host without a GPU, CI's).
    let mut first = None;
    for name in ["cuda", "metal", "wgpu"] {
        let device = report.backend(name).unwrap();
        match device.state {
            BackendState::Picked | BackendState::Usable => {
                assert!(
                    device.adapter.is_some()
                        && device.limits.is_some()
                        && device.probe_ms.is_some(),
                    "{name}"
                );
                first.get_or_insert(name);
                eprintln!(
                    "{name} {} on {}, probed in {:.0} ms, limits {:?}",
                    device.state.name(),
                    device.adapter.as_deref().unwrap(),
                    device.probe_ms.unwrap(),
                    device.limits.unwrap()
                );
            }
            other => {
                assert!(
                    matches!(other, BackendState::Failed | BackendState::NotBuilt),
                    "{name}: {other:?}"
                );
                assert!(device.reason.is_some());
                eprintln!(
                    "{name} is {}: {}",
                    other.name(),
                    device.reason.as_deref().unwrap()
                );
            }
        }
    }
    let picked = first.unwrap_or("cpu");
    assert_eq!(report.picked.as_deref(), Some(picked));
    assert_eq!(state(backends, picked), BackendState::Picked);
    if picked != "cpu" {
        assert_eq!(state(backends, "cpu"), BackendState::Usable);
    }
    assert!(report.log[0].starts_with(&format!("IPIR+SP answers are made by the {picked} backend")));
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
fn a_list_naming_a_native_backend_this_build_lacks_probes_it_as_not_built_and_goes_on_to_the_next()
{
    for (name, reason) in not_built() {
        let backends = Backends::probe(setting(&[name, "cpu"], true)).unwrap();
        assert_eq!(backends.picked(), Some("cpu"));
        let report = backends.report();
        assert_eq!(report.order, [name, "cpu"]);
        for other in ["cuda", "metal", "wgpu"] {
            let want = if other == name {
                BackendState::NotBuilt
            } else {
                BackendState::NotListed
            };
            assert_eq!(state(&backends, other), want, "{other}");
        }
        assert_eq!(
            report.log[0],
            format!("IPIR+SP answers are made by the cpu backend (setting {name},cpu)")
        );
        assert!(report.warnings.is_empty());
        let listed = |b: &str| {
            if b == name {
                format!("{b}: not-built ({reason})")
            } else {
                format!("{b}: not-listed (not in the answer backends' setting)")
            }
        };
        assert_eq!(
            report.summary(),
            format!(
                "{}; {}; {}; cpu: picked (answers on this machine's cores)",
                listed("cuda"),
                listed("metal"),
                listed("wgpu")
            )
        );
        let refused = backends.placement(Some(name)).err().unwrap();
        assert_eq!(refused.kind(), ErrorKind::Invalid);
        assert!(
            refused.message().contains(&format!(
                "\"{name}\" is not usable in this process: not-built ({reason})"
            )),
            "{refused}"
        );
    }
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
    // Not built, or built and failed here (no adapter): not usable either way.
    let cuda = backends.placement(Some("cuda")).err().unwrap();
    let state = if ipir_sp_core::backends().contains(&"cuda") {
        "failed"
    } else {
        "not-built"
    };
    assert!(
        cuda.message()
            .contains(&format!("not usable in this process: {state}")),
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
    // A device that refuses buffers above 16 MiB: the probe's table needs one of 32 MiB for its compiled matrix. (A
    // switch of `wgpu`'s own: the setting lists it and the CPU.)
    let limit: u64 = 16 << 20;
    let backends = Backends::probe(test_settings(Settings {
        order: Some(vec!["wgpu".to_string(), "cpu".to_string()]),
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
