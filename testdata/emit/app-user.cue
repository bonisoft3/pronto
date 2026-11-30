package emit

// The identity table every program with an auth plane (capabilities.auth or a
// server entity) declares, since the auth service writes its rows
// (#App._authUserRefusal).
_appUser: state: entities: AppUser: {
	table:      "app_user"
	durability: "live"
	access: {scope: "internal"}
	fields: [
		{name: "id", type: "uuid", pk: true},
		{name: "handle", type: "string", unique: true},
	]
}
