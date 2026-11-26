//! The build pool's size set before its first use (a process of its own: the pool is made once a process).

mod common;

use common::*;
use ipir_sp_client::profile::RING;
use ipir_sp_core::pools::{self, Witness, BUILD_THREAD_PREFIX};
use ipir_sp_core::{ErrorKind, Pool, Table};
use std::sync::mpsc;
use std::time::Duration;

#[test]
fn a_size_set_before_the_first_use_is_the_pools() {
    pools::set_build_threads(3).unwrap();
    pools::set_build_threads(3).unwrap();
    let refused = pools::set_build_threads(2).unwrap_err();
    assert_eq!(refused.kind(), ErrorKind::Invalid);
    assert_eq!(
        refused.message(),
        "the build pool has 3 threads already: its size is set once, before the pool's first use"
    );
    assert_eq!(pools::status().unwrap()[1].threads, 3);
    let mut names = pools::build_pool()
        .unwrap()
        .broadcast(|_| std::thread::current().name().unwrap().to_string());
    names.sort();
    assert_eq!(
        names,
        (0..3)
            .map(|i| format!("{BUILD_THREAD_PREFIX}{i}"))
            .collect::<Vec<_>>()
    );

    let rows = 2048;
    let cells = cells(rows, RING, 95);
    let (sent, received) = mpsc::channel();
    let blocks = blocks(rows, &cells);
    pools::spawn_build(
        Pool::Build,
        move || {
            let witness = Witness::new();
            let built = Table::build_witnessed(rows, 1, blocks, cpu(), &witness);
            (built.map(|(table, _)| table), witness.threads())
        },
        move |result| sent.send(result.unwrap()).unwrap(),
    )
    .unwrap();
    let (table, threads) = received.recv_timeout(Duration::from_secs(300)).unwrap();
    assert!(
        threads
            .iter()
            .all(|t| (0..3).any(|i| *t == format!("{BUILD_THREAD_PREFIX}{i}"))),
        "{threads:?}"
    );
    assert_equals_upstream(&table.unwrap(), rows, &cells, 6);
}
