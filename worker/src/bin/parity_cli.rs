use robopolice_worker::scoring::{score_batch, ScoreBatchRequest};
use std::io::{self, Read, Write};

fn main() {
    let mut input = String::new();
    io::stdin()
        .read_to_string(&mut input)
        .expect("read stdin JSON");
    let req: ScoreBatchRequest =
        serde_json::from_str(&input).expect("parse ScoreBatchRequest JSON");
    let res = score_batch(&req);
    let out = serde_json::to_string(&res).expect("serialize ScoreBatchResponse JSON");
    io::stdout()
        .write_all(out.as_bytes())
        .expect("write stdout");
}
