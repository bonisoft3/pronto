// Emits omnishell's raster server as a Cloudflare Container on the cluster Worker
// when the program declares capabilities.raster: true.
import * as path from 'node:path'

export interface ClusterRaster {
  port: number
  playwright: string
  deno: string
}

export async function clusterRaster(app: string): Promise<ClusterRaster | undefined> {
  try {
    const { raster } = JSON.parse(await Deno.readTextFile(path.join(app, '.pronto/cluster.json'))) as { raster?: ClusterRaster }
    return raster
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return undefined
    throw e
  }
}

export function rasterDockerfile(raster: ClusterRaster): string {
  return [
    `FROM ${raster.playwright}`,
    `COPY --from=${raster.deno} /usr/bin/deno /usr/local/bin/deno`,
    'WORKDIR /raster',
    `ENV DENO_DIR=/raster/.deno PORT=${raster.port}`,
    'COPY server/ server/',
    'RUN deno cache --frozen --config server/deno.json --lock server/deno.lock server/raster.ts',
    'USER pwuser',
    `EXPOSE ${raster.port}`,
    'ENTRYPOINT ["deno", "run", "--frozen", "--cached-only", "--config", "server/deno.json", "--lock", "server/deno.lock", "--allow-net", "--allow-env", "--allow-read", "--allow-write=/tmp", "--allow-run", "--allow-sys", "server/raster.ts"]',
    '',
  ].join('\n')
}

export function rasterBridgeClass(raster: ClusterRaster): string {
  return `
export class Raster extends Bridge {
  defaultPort = ${raster.port}
  sleepAfter = '10m'
  enableInternet = false
  envVars = { PORT: ${JSON.stringify(String(raster.port))} }
}
`
}

export async function writeEdgeRaster(out: string, omnishell: string, raster: ClusterRaster): Promise<void> {
  const serverDir = path.join(out, 'raster/server')
  await Deno.mkdir(serverDir, { recursive: true })
  for (const file of ['raster.ts', 'deno.json', 'deno.lock']) {
    await Deno.copyFile(path.join(omnishell, 'server', file), path.join(serverDir, file))
  }
  await Deno.writeTextFile(path.join(out, 'Dockerfile.raster'), rasterDockerfile(raster))
}
