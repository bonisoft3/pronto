package pronto.drive_test

import data.pronto.drive
import rego.v1

test_reader_can_target_but_cannot_edit if {
	drive.allow with input as {"action": "target", "shared": true, "facts": {"has_role": true}}
	not drive.allow with input as {"action": "edit_shared", "facts": {"role": "reader"}}
}

test_writer_cannot_share_owner_only_or_file_outside if {
	drive.allow with input as {"action": "write", "facts": {"role": "writer"}}
	not drive.allow with input as {"action": "write", "owner_only": true, "facts": {"role": "writer"}}
	not drive.allow with input as {"action": "edit_shared", "constrained": true, "facts": {"role": "writer", "fileable": false}}
}
