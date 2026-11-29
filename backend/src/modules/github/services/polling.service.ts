import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../../../prisma';
import { GitHubService } from '../github.service';
import { GitHubApiService } from './github-api.service';
import { CommitProcessorQueue } from '../queues/commit-processor.queue';
import { filterNewCommits } from '../utils/commit-sync.util';

/**
 * Batch size for processing commits during polling
 */
const POLLING_BATCH_SIZE = 100;

/**
 * Default hours to look back if no lastSyncAt is set
 */
const DEFAULT_LOOKBACK_HOURS = 2;

/**
 * Service for hourly polling of GitHub commits
 */
@Injectable()
export class PollingService {
  private readonly logger = new Logger(PollingService.name);
  private isPolling = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly githubService: GitHubService,
    private readonly githubApiService: GitHubApiService,
    private readonly commitProcessorQueue: CommitProcessorQueue,
  ) {}

  /**
   * Periodic cron job to poll for missed commits (every 5 minutes for timely sync)
   */
  @Cron(CronExpression.EVERY_5_MINUTES)
  async handleHourlyPolling(): Promise<void> {
    if (this.isPolling) {
      this.logger.warn('Polling already in progress, skipping this cycle');
      return;
    }

    this.isPolling = true;
    this.logger.log('Starting hourly commit polling');

    try {
      const enabledRepositories = await this.getEnabledRepositories();
      this.logger.log(`Found ${enabledRepositories.length} enabled repositories to poll`);

      let totalCommitsQueued = 0;

      for (const repository of enabledRepositories) {
        try {
          const commitsQueued = await this.pollRepository(repository);
          totalCommitsQueued += commitsQueued;
        } catch (error) {
          this.logger.error(`Failed to poll repository ${repository.fullName}: ${error}`);
          // Continue with other repositories even if one fails
        }
      }

      this.logger.log(
        `Hourly polling complete: ${totalCommitsQueued} commits queued from ${enabledRepositories.length} repositories`,
      );
    } catch (error) {
      this.logger.error(`Hourly polling failed: ${error}`);
    } finally {
      this.isPolling = false;
    }
  }

  /**
   * Poll a single repository for commits since last sync
   *
   * @param repository - Repository to poll
   * @returns Number of commits queued for processing
   */
  async pollRepository(repository: {
    id: string;
    organizationId: string;
    fullName: string;
    lastSyncAt: Date | null;
  }): Promise<number> {
    this.logger.debug(`Polling repository ${repository.fullName}`);

    const octokit = await this.githubService.getOctokitForOrganization(repository.organizationId);

    const [owner, repo] = repository.fullName.split('/');

    // Determine the start time for fetching commits
    const since = this.calculateSinceDate(repository.lastSyncAt);
    const until = new Date();

    this.logger.debug(`Fetching commits for ${repository.fullName} since ${since.toISOString()}`);

    // Fetch commits since last sync without extra per-commit getCommit calls
    const commits = await this.githubApiService.fetchCommitsList(
      octokit,
      owner,
      repo,
      repository.fullName,
      since,
      until,
    );

    if (commits.length === 0) {
      this.logger.debug(`No new commits found for ${repository.fullName}`);
      await this.updateLastSyncTime(repository.id);
      return 0;
    }

    this.logger.log(
      `Found ${commits.length} commits for ${repository.fullName} since ${since.toISOString()}`,
    );

    // Filter out commits that already exist
    const newCommits = await filterNewCommits(this.prisma, repository.id, commits);

    if (newCommits.length === 0) {
      this.logger.debug(
        `All ${commits.length} commits already processed for ${repository.fullName}`,
      );
      await this.updateLastSyncTime(repository.id);
      return 0;
    }

    this.logger.log(`${newCommits.length} new commits to process for ${repository.fullName}`);

    // Queue commits in bulk batches; CommitProcessor fetches full details once
    let commitsQueued = 0;
    for (let i = 0; i < newCommits.length; i += POLLING_BATCH_SIZE) {
      const batch = newCommits.slice(i, i + POLLING_BATCH_SIZE);
      const queuedJobs = await this.commitProcessorQueue.addCommitJobs(
        batch,
        repository.id,
        repository.organizationId,
      );
      commitsQueued += queuedJobs.length;
    }

    // Update last sync time
    await this.updateLastSyncTime(repository.id);

    return commitsQueued;
  }

  /**
   * Get all enabled repositories for polling
   */
  private async getEnabledRepositories(): Promise<
    Array<{
      id: string;
      organizationId: string;
      fullName: string;
      lastSyncAt: Date | null;
    }>
  > {
    return this.prisma.repository.findMany({
      where: {
        isEnabled: true,
        organization: {
          githubConnections: {
            some: {
              id: { not: '' },
            },
          },
        },
      },
      select: {
        id: true,
        organizationId: true,
        fullName: true,
        lastSyncAt: true,
      },
    });
  }

  /**
   * Calculate the 'since' date for fetching commits
   * Uses lastSyncAt if available, otherwise defaults to 2 hours ago
   */
  private calculateSinceDate(lastSyncAt: Date | null): Date {
    if (lastSyncAt) {
      return lastSyncAt;
    }

    // Default to 2 hours ago if no lastSyncAt
    const since = new Date();
    since.setHours(since.getHours() - DEFAULT_LOOKBACK_HOURS);
    return since;
  }

  /**
   * Update the last sync time for a repository
   */
  private async updateLastSyncTime(repositoryId: string): Promise<void> {
    await this.prisma.repository.update({
      where: { id: repositoryId },
      data: { lastSyncAt: new Date() },
    });
  }

  /**
   * Manually trigger polling for a specific repository
   * Useful for testing or on-demand sync
   */
  async triggerPollingForRepository(repositoryId: string): Promise<number> {
    const repository = await this.prisma.repository.findUnique({
      where: { id: repositoryId },
      select: {
        id: true,
        organizationId: true,
        fullName: true,
        lastSyncAt: true,
        isEnabled: true,
      },
    });

    if (!repository) {
      throw new Error(`Repository ${repositoryId} not found`);
    }

    if (!repository.isEnabled) {
      throw new Error(`Repository ${repository.fullName} is not enabled`);
    }

    return this.pollRepository(repository);
  }

  /**
   * Get polling status for monitoring
   */
  getPollingStatus(): { isPolling: boolean } {
    return { isPolling: this.isPolling };
  }
}
