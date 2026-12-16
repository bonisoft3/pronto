// Only the integration stack accepts these synthetic subjects. A fresh code
// names a fresh subject, even when the issuer repeats the same email claim.
import { Buffer } from "node:buffer";
import { generateKeyPairSync, sign } from "node:crypto";

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const issuer = "http://test-issuer:8080";
Deno.serve({ port: 8080 }, async (req) => {
  switch (new URL(req.url).pathname) {
    case "/.well-known/openid-configuration":
      return Response.json({
        issuer, authorization_endpoint: issuer + "/authorize", token_endpoint: issuer + "/token",
        jwks_uri: issuer + "/keys", id_token_signing_alg_values_supported: ["RS256"],
      });
    case "/keys":
      return Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "fixture", use: "sig", alg: "RS256" }] });
    case "/token": {
      const sub = new URLSearchParams(await req.text()).get("code");
      const iat = Math.floor(Date.now() / 1000);
      const claims = {
        sub, iat, exp: iat + 300, iss: issuer, aud: "test-client",
        name: "Sam", email_verified: true,
        ...(sub?.startsWith("workspace-") ? { email: `${sub}@example.test`, hd: "example.test" } : { email: "sam@example.test" }),
      };
      const input = encode({ alg: "RS256", kid: "fixture" }) + "." + encode(claims);
      const signature = sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url");
      return Response.json({ access_token: "fixture", token_type: "Bearer", id_token: input + "." + signature });
    }
    default:
      return new Response(null, { status: 404 });
  }
});
