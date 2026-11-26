//! What the client refuses, each with an error that says what: shapes outside the profile, a row outside the table,
//! masks of another length or another setup, an answer of another length, another setup or another request, and a
//! request's state used with another table's masks.
mod common;

use ipir_sp_client::{check_shape, profile, Client, TableSetup};

fn message<T>(result: Result<T, ipir_sp_client::Error>) -> String {
    match result {
        Ok(_) => panic!("expected an error"),
        Err(e) => e.to_string(),
    }
}

#[test]
fn shapes_outside_the_profile_are_refused() {
    for (rows, cols) in [(0, 2048), (1000, 2048), (34_816, 2048), (65_536, 2048)] {
        let text = message(TableSetup::new(rows, cols));
        assert!(
            text.contains("rows must be a multiple of 2048 from 2048 to 32768"),
            "{text}"
        );
    }
    for (rows, cols) in [(2048, 0), (2048, 3000), (2048, 526_336)] {
        let text = message(TableSetup::new(rows, cols));
        assert!(
            text.contains("columns must be a multiple of 2048 from 2048 to 524288"),
            "{text}"
        );
    }
    let text = message(check_shape(32_768, 34_816));
    assert!(
        text.contains("at most 2^30 cells, 32768 × 34816 is more"),
        "{text}"
    );
    assert!(check_shape(32_768, 32_768).is_ok());
    assert!(check_shape(2048, 524_288).is_ok());
}

#[test]
fn a_row_outside_the_table_is_refused() {
    let setup = TableSetup::new(2048, 2048).unwrap();
    let text = message(setup.request_from_randomness(2048, [1; 32]));
    assert_eq!(text, "row 2048 is outside a table of 2048 rows");
    let (_, client) = common::table(2048, 2048);
    assert_eq!(
        message(client.request(2048)),
        "row 2048 is outside a table of 2048 rows"
    );
    assert_eq!(
        message(client.request_from_randomness(usize::MAX, [1; 32])),
        format!("row {} is outside a table of 2048 rows", usize::MAX)
    );
}

#[test]
fn masks_of_another_length_or_setup_are_refused() {
    let (server, _) = common::table(2048, 2048);
    let masks = server.published().to_bytes();
    let text = message(Client::new(
        TableSetup::new(2048, 2048).unwrap(),
        &masks[1..],
    ));
    assert_eq!(
        text,
        "the masks of a 2048 × 2048 table are 14884 bytes, got 14883"
    );
    // The masks of a 4,096-row table of the same width have the same length and another setup identifier.
    let (other, _) = common::table(4096, 2048);
    let other_masks = other.published().to_bytes();
    assert_eq!(other_masks.len(), masks.len());
    let text = message(Client::new(
        TableSetup::new(2048, 2048).unwrap(),
        &other_masks,
    ));
    assert!(
        text.starts_with("these masks are not those of a 2048 × 2048 table"),
        "{text}"
    );
    // A mask coefficient changed keeps the header: accepted as masks (the client cannot know the table's cells), and
    // the answers then fail to decode correctly; the identifier is what binds masks to a setup.
    let mut tampered = masks.clone();
    tampered[40] ^= 1;
    assert!(Client::new(TableSetup::new(2048, 2048).unwrap(), &tampered).is_ok());
}

#[test]
fn answers_of_another_length_setup_or_request_are_refused() {
    let (server, client) = common::table(2048, 2048);
    let a = client.request_from_randomness(3, [3; 32]).unwrap();
    let b = client.request_from_randomness(4, [4; 32]).unwrap();
    let (answer_a, _) = server.respond(a.bytes()).unwrap();
    // Another length.
    assert_eq!(
        message(client.decode(&a, &answer_a[..answer_a.len() - 1])),
        "an answer from a table of 2048 columns is 5700 bytes, got 5699"
    );
    assert_eq!(
        message(client.decode(&a, &[])),
        "an answer from a table of 2048 columns is 5700 bytes, got 0"
    );
    // Another request's answer: it carries the other request's SHA-256.
    let text = message(client.decode(&b, &answer_a));
    assert!(
        text.starts_with("this answer is not the answer of this table to this request"),
        "{text}"
    );
    // Another setup's answer, of the same length: a 4,096-row table of the same width.
    let (other_server, other_client) = common::table(4096, 2048);
    let other = other_client.request_from_randomness(3, [3; 32]).unwrap();
    let (other_answer, _) = other_server.respond(other.bytes()).unwrap();
    assert_eq!(other_answer.len(), answer_a.len());
    let text = message(client.decode(&a, &other_answer));
    assert!(
        text.starts_with("this answer is not the answer of this table to this request"),
        "{text}"
    );
    // The right answer still decodes after all of that.
    assert_eq!(
        client.decode(&a, &answer_a).unwrap(),
        common::row_cells(2048, 2048, 3)
    );
}

#[test]
fn a_state_decodes_only_with_the_masks_it_was_made_with() {
    // Two tables of one shape and other cells: one setup, other masks.
    let rows = 2048;
    let (_, client) = common::table(rows, 2048);
    let zero = common::server(rows, 2048, vec![0; rows * 2048]);
    let zero_client = Client::new(
        TableSetup::new(rows, 2048).unwrap(),
        &zero.published().to_bytes(),
    )
    .unwrap();
    let state = zero_client.request_from_randomness(9, [9; 32]).unwrap();
    let (answer, _) = zero.respond(state.bytes()).unwrap();
    assert_eq!(zero_client.decode(&state, &answer).unwrap(), vec![0; 2048]);
    let text = message(client.decode(&state, &answer));
    assert!(
        text.starts_with("this answer is not the answer of this table to this request"),
        "{text}"
    );
    assert!(text.contains("mask digest"), "{text}");
    assert_eq!(profile::response_bytes(2048), answer.len());
}
