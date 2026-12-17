package emit

import pronto "github.com/bonisoft3/pronto"

_cachedBuild: _reducingBuild & {
	checks: {
		ship:  {priority: 2, cmds: ["ship"], note: "ship"}
		other: {priority: 2, cmds: ["other"], note: "other"}
	}
	integrationCache: {
		machines: parcel: files: ["machines/parcel.sql"]
		checks: ship: ["parcel"]
	}
}
_cachedFiles: (pronto.#emit & {code: _reducing, cluster: _reducingCluster, terminal: _reducingTerminal, loop: _reducingLoop, build: _cachedBuild}).files
integrationGraph: _cachedFiles[".pronto/integration-cache.json"].data
integrationContacts: integrationGraph.contacts.parcel & ["table:Parcel", "table:parcel"]
integrationCommand: _cachedFiles[".say.json"].data.say.integrate.rulemap["pronto-integrate-2"].cmds[0].do & =~"integration-cache.ts.*ci-other,ci-ship"
