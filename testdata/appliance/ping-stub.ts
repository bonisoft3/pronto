const port = Number(Deno.args[0] ?? "8091");
let calls = 0;
Deno.serve({ hostname: Deno.args[1] ?? "127.0.0.1", port }, (request) => {
  const path = new URL(request.url).pathname;
  if (request.method === "GET" && path === "/calls") return Response.json(calls);
  if (request.method !== "POST" || path !== "/ping") return new Response(null, { status: 404 });
  calls++;
  return Response.json({ answer: "from-the-stub" });
});
