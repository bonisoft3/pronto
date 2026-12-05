fn main() {
    let rt = rquickjs::Runtime::new().unwrap();
    let cx = rquickjs::Context::full(&rt).unwrap();
    cx.with(|cx| {
        let v: String = cx.eval(r#"const fold = (s, e) => ({ ...s, total: s.total + e.n }); JSON.stringify([{n:2},{n:3}].reduce(fold, {total: 0}))"#).unwrap();
        println!("{v}");
    });
}
