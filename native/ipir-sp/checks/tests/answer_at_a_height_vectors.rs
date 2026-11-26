//! The test vectors of an answer at an earlier height (`test/private-sync/vectors/answer-at-a-height/answers.json`),
//! read back. The committed file is what the example `answer_at_a_height_vectors` writes (which checks, as it makes
//! them, that the answer at A from the table at B is the table built whole at A's); and from the file alone, the
//! request rebuilt from its randomness is the request's bytes, each answer is bound to it and to the setup, and
//! decodes with that height's masks to the cells the file gives, which are the cells of the row at that height.
use ipir_sp::native::{NativePublished, NativeRequest};
use ipir_sp_checks::answer_at_a_height::*;
use ipir_sp_checks::*;
use rand_chacha::{rand_core::SeedableRng, ChaCha20Rng};
use serde_json::Value;
use sha2::{Digest, Sha256};

fn vectors_text() -> String {
    let path = crate_file(ANSWER_AT_A_HEIGHT_VECTORS);
    std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()))
}

fn unhex(s: &str) -> Vec<u8> {
    assert!(s.len().is_multiple_of(2));
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
        .collect()
}

#[test]
fn the_committed_vectors_are_what_the_example_writes() {
    assert_eq!(
        vectors_text(),
        answer_at_a_height_vectors(),
        "rewrite them with the example answer_at_a_height_vectors"
    );
}

#[test]
fn each_answer_decodes_to_its_heights_cells() {
    let file: Value = serde_json::from_str(&vectors_text()).expect("the vectors are JSON");
    let rows = file["rows"].as_u64().unwrap() as usize;
    let row = file["row"].as_u64().unwrap() as usize;
    assert_eq!((rows, row), (VECTOR_ROWS, VECTOR_ROW));
    let randomness: [u8; 32] = unhex(file["requestRandomness"].as_str().unwrap())
        .try_into()
        .unwrap();
    let request = unhex(file["request"].as_str().unwrap());
    let digest = unhex(file["requestSha256"].as_str().unwrap());
    assert_eq!(request.len(), request_len(rows));
    assert_eq!(digest, Sha256::digest(&request)[..]);
    let (a, b) = vector_cells();
    for (name, cells, height) in [("atA", &a, &file["atA"]), ("atB", &b, &file["atB"])] {
        let cols = height["cols"].as_u64().unwrap() as usize;
        let setup = setup(rows, cols);
        let mut rng = ChaCha20Rng::from_seed(randomness);
        let asked = NativeRequest::generate_with_rng(&setup, row, &mut rng).unwrap();
        assert_eq!(
            asked.bytes(),
            &request[..],
            "{name}: one request for both heights"
        );
        let masks = unhex(height["masks"].as_str().unwrap());
        assert_eq!(masks.len(), published_len(cols));
        let published = NativePublished::from_bytes(&setup, &masks).unwrap();
        let answer = unhex(height["answer"].as_str().unwrap());
        assert_eq!(
            answer.len(),
            answer_len(cols),
            "{name}: {cols} columns' worth"
        );
        assert_eq!(&answer[..4], b"RNR2");
        assert_eq!(answer[4..36], setup.id());
        assert_eq!(answer[36..68], digest[..]);
        let decoded = asked.decode(&published, &answer).unwrap();
        let listed: Vec<u64> = height["cells"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| c.as_u64().unwrap())
            .collect();
        assert_eq!(decoded, listed, "{name}");
        let truth: Vec<u64> = (0..cols)
            .map(|col| u64::from(cells[col * rows + row]))
            .collect();
        assert_eq!(listed, truth, "{name}: the row's cells at that height");
    }
    assert_ne!(file["atA"]["cells"], file["atB"]["cells"]);
}
