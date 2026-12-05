use dbsp::{utils::Tup2, OrdIndexedZSet, Runtime};
fn main() {
    let (mut handle, (input, output)) = Runtime::init_circuit(1, |circuit| {
        let (sales, input) = circuit.add_input_indexed_zset::<u64, i64>();
        let totals = sales.aggregate_linear(|amount: &i64| *amount);
        Ok((input, totals.output()))
    }).unwrap();
    input.append(&mut vec![Tup2(1u64, Tup2(2i64, 1)), Tup2(1, Tup2(3, 1)), Tup2(2, Tup2(5, 1))]);
    handle.transaction().unwrap();
    input.append(&mut vec![Tup2(1u64, Tup2(3i64, -1))]);
    handle.transaction().unwrap();
    let out: OrdIndexedZSet<u64, i64> = output.consolidate();
    println!("{:?}", out);
}
