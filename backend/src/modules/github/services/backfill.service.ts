import { Injectable, Logger, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PrismaService } from '../../../prisma';
import { GitHubService } from '../github.service';
import { GitHubApiService } from './github-api.service';
import { CommitProcessorQueue } from '../queues/commit-processor.queue';
import { filterNewCommits } from '../utils/commit-sync.util';

/**
 * Default backfill period in days (1 year to encompass full historical context)
 */
const DEFAULT_BACKFILL_DAYS = 365;

/**
 * Batch size for queueing commits
 */
const COMMIT_BATCH_SIZE = 100;

/**
 * Service for backfilling historical commits from GitHub
 */
@Injectable()
export class BackfillService {
  private readonly logger = new Logger(BackfillService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly githubService: GitHubService,
    private readonly githubApiService: GitHubApiService,
    private readonly commitProcessorQueue: CommitProcessorQueue,
    @Optional() private readonly eventEmitter?: EventEmitter2,
  ) {}

  /**
   * Backfill commits for a repository for the last N days (0 = full history)
   *
   * @param repositoryId - Internal repository ID
   * @param days - Number of days to backfill (default: 365, 0 = all history)
   * @returns Number of commits queued for processing
   */
  async backfillRepository(
    repositoryId: string,
    days: number = DEFAULT_BACKFILL_DAYS,
  ): Promise<{ commitsQueued: number; startDate: Date | null; endDate: Date }> {
    this.logger.log(`Starting backfill for repository ${repositoryId} (window: ${days === 0 ? 'all history' : `${days} days`})`);

    const repository = await this.prisma.repository.findUnique({
      where: { id: repositoryId },
      include: { organization: true },
    });

    if (!repository) {
      throw new Error(`Repository ${repositoryId} not found`);
    }

    const octokit = await this.githubService.getOctokitForOrganization(repository.organizationId);

    const [owner, repo] = repository.fullName.split('/');
    const endDate = new Date();
    let startDate: Date | undefined;
    if (days && days > 0) {
      startDate = new Date();
      startDate.setDate(startDate.getDate() - days);
    }

    this.logger.log(
      `Fetching commits for ${repository.fullName} from ${startDate ? startDate.toISOString() : 'beginning of repository'} to ${endDate.toISOString()}`,
    );

    const commits = await this.githubApiService.fetchCommitsList(
      octokit,
      owner,
      repo,
      repository.fullName,
      startDate,
      endDate,
    );

    this.logger.log(`Found ${commits.length} commits to backfill for ${repository.fullName}`);

    // Filter out commits that already exist in the database
    const newCommits = await filterNewCommits(this.prisma, repositoryId, commits);
    const existingCount = commits.length - newCommits.length;

    this.logger.log(
      `${newCommits.length} new commits to process (${existingCount} already exist)`,
    );

    // Enqueue commits in bulk batches; CommitProcessor fetches full commit details once
    let commitsQueued = 0;
    for (let i = 0; i < newCommits.length; i += COMMIT_BATCH_SIZE) {
      const batch = newCommits.slice(i, i + COMMIT_BATCH_SIZE);
      const queuedJobs = await this.commitProcessorQueue.addCommitJobs(
        batch,
        repositoryId,
        repository.organizationId,
        { isBackfill: true },
      );
      commitsQueued += queuedJobs.length;

      this.logger.debug(
        `Queued batch ${Math.floor(i / COMMIT_BATCH_SIZE) + 1}: ${queuedJobs.length} commits`,
      );
    }

    // Update repository last sync time
    await this.prisma.repository.update({
      where: { id: repositoryId },
      data: { lastSyncAt: new Date() },
    });

    if (commitsQueued > 0) {
      this.eventEmitter?.emit('repository.backfill.completed', {
        repositoryId,
        organizationId: repository.organizationId,
      });
    }

    this.logger.log(
      `Backfill complete for ${repository.fullName}: ${commitsQueued} commits queued`,
    );

    return { commitsQueued, startDate: startDate ?? null, endDate };
  }

  /**
   * Get backfill status for a repository
   *
   * @param repositoryId - Internal repository ID
   * @returns Backfill status information
   */
  async getBackfillStatus(repositoryId: string): Promise<{
    lastSyncAt: Date | null;
    totalCommits: number;
    oldestCommit: Date | null;
    newestCommit: Date | null;
  }> {
    const repository = await this.prisma.repository.findUnique({
      where: { id: repositoryId },
    });

    if (!repository) {
      throw new Error(`Repository ${repositoryId} not found`);
    }

    const commitCount = await this.prisma.commit.count({
      where: { repositoryId },
    });

    const oldestCommit = await this.prisma.commit.findFirst({
      where: { repositoryId },
      orderBy: { committedAt: 'asc' },
      select: { committedAt: true },
    });

    const newestCommit = await this.prisma.commit.findFirst({
      where: { repositoryId },
      orderBy: { committedAt: 'desc' },
      select: { committedAt: true },
    });

    return {
      lastSyncAt: repository.lastSyncAt,
      totalCommits: commitCount,
      oldestCommit: oldestCommit?.committedAt || null,
      newestCommit: newestCommit?.committedAt || null,
    };
  }
}
