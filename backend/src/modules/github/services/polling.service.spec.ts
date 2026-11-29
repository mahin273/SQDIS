import { PollingService } from './polling.service';
import type { PrismaService } from '../../../prisma';
import type { GitHubService } from '../github.service';
import type { GitHubApiService } from './github-api.service';
import type { CommitProcessorQueue } from '../queues/commit-processor.queue';
import type { ParsedCommitData } from '../dto/webhook-payload.dto';

describe('PollingService', () => {
  let service: PollingService;
  let prisma: {
    repository: { update: jest.Mock };
    commit: { findMany: jest.Mock };
  };
  let githubService: { getOctokitForOrganization: jest.Mock };
  let githubApiService: { fetchCommitsList: jest.Mock; fetchCommitDetails: jest.Mock };
  let commitProcessorQueue: { addCommitJobs: jest.Mock };

  beforeEach(() => {
    prisma = {
      repository: {
        update: jest.fn().mockResolvedValue({}),
      },
      commit: {
        findMany: jest.fn().mockResolvedValue([{ sha: 'sha-old' }]),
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

    service = new PollingService(
      prisma as unknown as PrismaService,
      githubService as unknown as GitHubService,
      githubApiService as unknown as GitHubApiService,
      commitProcessorQueue as unknown as CommitProcessorQueue,
    );
  });

  it('queues unseen commits from fetchCommitsList without pre-fetching getCommit', async () => {
    const commits: ParsedCommitData[] = [
      {
        sha: 'sha-old',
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
        sha: 'sha-fresh',
        message: 'fresh',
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

    const queued = await service.pollRepository({
      id: 'repo-1',
      organizationId: 'org-1',
      fullName: 'acme/api',
      lastSyncAt: new Date('2026-11-01T00:00:00Z'),
    });

    expect(githubApiService.fetchCommitDetails).not.toHaveBeenCalled();
    expect(commitProcessorQueue.addCommitJobs).toHaveBeenCalledWith(
      [commits[1]],
      'repo-1',
      'org-1',
    );
    expect(prisma.repository.update).toHaveBeenCalled();
    expect(queued).toBe(1);
  });
});
