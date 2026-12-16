// A provider proves its own subject. Only the broker's email code can
// replace social_only with an address, even if a form submits both.
local claims = std.extVar('claims');
{
  identity: {
    traits: {
      social_only: true,
      [if std.objectHas(claims, 'name') && std.isString(claims.name) && std.length(claims.name) <= 200 then 'name']: claims.name,
    },
  },
}
