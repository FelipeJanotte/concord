/**
 * Aplica as migrations do banco e sai. Na Vercel roda no build do serviço do servidor (`vercel.json`), uma vez por
 * deploy, porque as instâncias do servidor não migram ao abrir (`databaseConfigFromEnv`).
 *
 *   npm run db:migrate
 *
 * Só migra em produção na Vercel (`VERCEL_ENV=production`): os previews usam o mesmo banco, e uma migration de uma
 * branch ainda não mergeada não pode alterar o banco de todo mundo. Fora da Vercel migra sempre.
 */
import '../env'
import { migratePostgres, migrationUrlFromEnv } from '../db/client'

export function shouldMigrate(env: NodeJS.ProcessEnv): boolean {
  return !env.VERCEL || env.VERCEL_ENV === 'production'
}

async function main(): Promise<void> {
  if (!shouldMigrate(process.env)) {
    console.log(`[migrate] ${process.env.VERCEL_ENV}: migrations só rodam no deploy de produção`)
    return
  }
  const url = migrationUrlFromEnv(process.env)
  if (!url) {
    console.log('[migrate] sem DATABASE_URL: nada a fazer (o PGlite migra ao abrir)')
    return
  }
  await migratePostgres(url)
  console.log(`[migrate] banco em dia (${new URL(url).hostname})`)
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[migrate] falhou:', err)
    process.exit(1)
  })
}
