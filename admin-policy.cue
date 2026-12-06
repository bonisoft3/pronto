package pronto

#Admin: {
	emails: [...string & =~"^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$"]
	membership: *"AdminMember" | string
}

#adminPolicy: {
	code: _
	let member = code.state.entities[code.capabilities.admin.membership]
	out: {
		emails: code.capabilities.admin.emails
		membership: {table: member.table, group: member.access.group, user: member.access.user}
		if code.flagDefinitions != _|_ {flags: true}
		conversions: code.meta.ads.buy.conversions != _|_
	}
}
