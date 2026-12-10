package pronto.drive

import rego.v1

# METADATA
# scope: document
# compile:
#   unknowns: [input.facts]
allow if {
	input.action == "read"
	input.public_read
}

allow if {
	input.action in {"read", "target", "identify"}
	input.facts.owner == input.facts.subject
}

allow if {
	input.action == "read"
	input.shared
	input.facts.reached == true
}

allow if {
	input.action == "target"
	input.shared
	input.facts.has_role == true
}

allow if {
	input.action == "child_read"
	input.facts.reached == true
}

allow if {
	input.action == "child_target"
	input.facts.has_role == true
}

allow if {
	input.action == "write"
	input.owner_only
	input.facts.role == "owner"
}

allow if {
	input.action == "write"
	not input.owner_only
	writer
}

allow if {
	input.action == "public_select"
	input.principal == "app_user"
}

allow if {
	input.action == "public_select"
	input.principal == "anon"
	not input.auth_required
}

allow if {
	input.action == "public_write"
	input.write in [true, "update"]
}

can_file if not input.constrained

can_file if {
	input.constrained
	input.facts.fileable == true
}

allow if {
	input.action == "create"
	input.facts.owner == input.facts.subject
	can_file
}

allow if {
	input.action == "edit_shared"
	writer
	can_file
}

allow if {
	input.action == "owner_guard"
	input.facts.different_owner == true
}

allow if {
	input.action == "grantee"
	input.facts.member == input.facts.subject
}

allow if {
	input.action == "grantee"
	input.groups
	input.facts.in_group == true
}

allow if {
	input.action == "member"
	input.facts.member == input.facts.subject
}

allow if {
	input.action == "inherit"
	input.facts.parent_visible == true
}

writer if input.facts.role in ["owner", "writer"]

# A person can hold multiple grants. The first matching role wins.
role_order := ["owner", "writer", "reader"]
