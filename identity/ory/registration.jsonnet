// Form traits can override the mapper. Check the merged login identifier
// against the addresses Kratos verified before it persists credentials.
function(ctx)
local i = ctx.identity;
local addresses = if std.objectHas(i, 'verifiable_addresses') then i.verifiable_addresses else [];
{
  allowed: if std.objectHas(i.traits, 'email') then
    std.isArray(addresses) && std.length([
      a for a in addresses
      if a.via == 'email' && a.verified && a.value == i.traits.email
    ]) > 0
  else std.objectHas(i.traits, 'social_only') && i.traits.social_only == true,
}
