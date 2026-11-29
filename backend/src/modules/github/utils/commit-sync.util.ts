import { PrismaService } from '../../../prisma';
import { ParsedCommitData } from '../dto/webhook-payload.dto';

const SHA_LOOKUP_CHUNK_SIZE = 1000;

/**
 * Filter out commits whose SHA already exists in PostgreSQL for the repository.
 * Chunks the IN clause to avoid exceeding database bind parameter limits on large histories.
 */
export async function filterNewCommits(
  prisma: PrismaService,
  repositoryId: string,
  commits: ParsedCommitData[],
): Promise<ParsedCommitData[]> {
  if (commits.length === 0) {
    return [];
  }

  const existingShas = new Set<string>();
  const shas = commits.map((c) => c.sha);

  for (let i = 0; i < shas.length; i += SHA_LOOKUP_CHUNK_SIZE) {
    const chunk = shas.slice(i, i + SHA_LOOKUP_CHUNK_SIZE);
    const existing = await prisma.commit.findMany({
      where: {
        repositoryId,
        sha: { in: chunk },
      },
      select: { sha: true },
    });
    for (const row of existing) {
      existingShas.add(row.sha);
    }
  }

  return commits.filter((c) => !existingShas.has(c.sha));
}
