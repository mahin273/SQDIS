import type { EventEmitter2 } from '@nestjs/event-emitter';
import { BackfillService } from './backfill.service';
import type { PrismaService } from '../../../prisma';
import type { GitHubService } from '../github.service';
import type { GitHubApiService } from './github-api.service';
import type { CommitProcessorQueue } from '../queues/commit-processor.queue';
import type { ParsedCommitData } from '../dto/webhook-payload.dto';

describe('BackfillService', () => {
  let service: BackfillService;
  let prisma: {
    repository: { findUnique: jest.Mock; update: jest.Mock };
    commit: { findMany: jest.Mock };
  };
  let githubService: { getOctokitForOrganization: jest.Mock };
  let githubApiService: { fetchCommitsList: jest.Mock; fetchCommitDetails: jest.Mock };
  let commitProcessorQueue: { addCommitJobs: jest.Mock };
  let eventEmitter: { emit: jest.Mock };

  beforeEach(() => {
    prisma = {
      repository: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'repo-1',
          organizationId: 'org-1',
          fullName: 'acme/api',
          organization: { id: 'org-1' },
        }),
        update: jest.fn().mockResolvedValue({}),
      },
      commit: {
        findMany: jest.fn().mockResolvedValue([{ sha: 'sha-existing' }]),
      },
    };
    githubService = {
      getOctokitForOrganization: jest.fn().mockResolvedValue({}),
    };
    githubApiService = {
      fetchCommitsList: jest.fn(),
      fetchCommitDetails: jest.fn(),
    };
    commitProcessorQueue = {
      addCommitJobs: jest.fn().mockImplementation((commits: ParsedCommitData[]) =>
        Promise.resolve(commits.map((c) => ({ id: `commit-${c.sha}-repo-1` }))),
      ),
    };
    eventEmitter = {
      emit: jest.fn(),
    };

    service = new BackfillService(
      prisma as unknown as PrismaService,
      githubService as unknown as GitHubService,
      githubApiService as unknown as GitHubApiService,
      commitProcessorQueue as unknown as CommitProcessorQueue,
      eventEmitter as unknown as EventEmitter2,
    );
  });

  it('enqueues only new commits in bulk with isBackfill and emits completion event', async () => {
    const commits: ParsedCommitData[] = [
      {
        sha: 'sha-existing',
        message: 'old',
        timestamp: new Date('2026-11-01T00:00:00Z'),
        authorName: 'Alice',
        authorEmail: 'alice@example.com',
        committerName: 'Alice',
        committerEmail: 'alice@example.com',
        filesAdded: [],
        filesRemoved: [],
        filesModified: [],
        repositoryId: 0,
        repositoryFullName: 'acme/api',
        forced: false,
      },
      {
        sha: 'sha-new',
        message: 'new',
        timestamp: new Date('2026-11-02T00:00:00Z'),
        authorName: 'Bob',
        authorEmail: 'bob@example.com',
        committerName: 'Bob',
        committerEmail: 'bob@example.com',
        filesAdded: [],
        filesRemoved: [],
        filesModified: [],
        repositoryId: 0,
        repositoryFullName: 'acme/api',
        forced: false,
      },
    ];
    githubApiService.fetchCommitsList.mockResolvedValue(commits);

    const result = await service.backfillRepository('repo-1', 30);

    expect(githubApiService.fetchCommitDetails).not.toHaveBeenCalled();
    expect(commitProcessorQueue.addCommitJobs).toHaveBeenCalledTimes(1);
    expect(commitProcessorQueue.addCommitJobs).toHaveBeenCalledWith(
      [commits[1]],
      'repo-1',
      'org-1',
      { isBackfill: true },
    );
    expect(eventEmitter.emit).toHaveBeenCalledWith('repository.backfill.completed', {
      repositoryId: 'repo-1',
      organizationId: 'org-1',
    });
    expect(prisma.repository.update).toHaveBeenCalled();
    expect(result.commitsQueued).toBe(1);
  });

  it('does not emit backfill completion event when all commits already exist', async () => {
    githubApiService.fetchCommitsList.mockResolvedValue([
      {
        sha: 'sha-existing',
        message: 'old',
        timestamp: new Date('2026-11-01T00:00:00Z'),
        authorName: 'Alice',
        authorEmail: 'alice@example.com',
        committerName: 'Alice',
        committerEmail: 'alice@example.com',
        filesAdded: [],
        filesRemoved: [],
        filesModified: [],
        repositoryId: 0,
        repositoryFullName: 'acme/api',
        forced: false,
      },
    ]);

    const result = await service.backfillRepository('repo-1', 30);

    expect(result.commitsQueued).toBe(0);
    expect(commitProcessorQueue.addCommitJobs).not.toHaveBeenCalled();
    expect(eventEmitter.emit).not.toHaveBeenCalled();
  });

  it('defaults backfill window to 90 days when days parameter is omitted', async () => {
    githubApiService.fetchCommitsList.mockResolvedValue([]);

    const result = await service.backfillRepository('repo-1');

    expect(result.startDate).not.toBeNull();
    const diffDays = Math.round(
      (result.endDate.getTime() - result.startDate!.getTime()) / (1000 * 60 * 60 * 24),
    );
    expect(diffDays).toBeGreaterThanOrEqual(89);
    expect(diffDays).toBeLessThanOrEqual(91);
  });
});
