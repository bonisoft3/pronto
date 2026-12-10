package drive
import rego.v1

# METADATA
# scope: document
# compile:
#   unknowns: [input.document, input.actor, input.grant_row, input.member]
allow if {
    input.path == "owner"
    input.document.owner_id == input.actor.id
}
allow if {
    input.path == "shared"
    input.document.id == input.grant_row.document_id
    input.grant_row.group_id == input.member.group_id
    input.member.user_id == input.actor.id
    input.grant_row.role in input.roles
}
