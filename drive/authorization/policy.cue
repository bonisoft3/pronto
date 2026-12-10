package drive

revisions: drive: {
	module: "drive.rego"
	filters: {for name, spec in {
		owner:          {action: "identify"}
		create:         {action: "create"}
		private_read:   {action: "read"}
		shared_read:    {action: "read", shared: true}
		public_read:    {action: "read", public_read: true}
		private_target: {action: "target"}
		shared_target:  {action: "target", shared: true}
		child_read:     {action: "child_read"}
		child_target:   {action: "child_target"}
		writer:         {action: "write"}
		share_owner:    {action: "write", owner_only: true}
		create_within:  {action: "create", constrained: true}
		edit:           {action: "edit_shared"}
		edit_within:    {action: "edit_shared", constrained: true}
		owner_guard:    {action: "owner_guard"}
		member:         {action: "member"}
		grantee:        {action: "grantee"}
		group_grantee:  {action: "grantee", groups: true}
		inherit:        {action: "inherit"}
		app_read:       {action: "public_select", principal: "app_user"}
		for required in [true, false] {"anon_\(required)": {action: "public_select", principal: "anon", auth_required: required}}
		for w in [true, false, "update"] {"public_write_\(w)": {action: "public_write", write: w}}
	} {(name): {rule: "pronto/drive/allow", input: spec, mappings: {}}}}
}
