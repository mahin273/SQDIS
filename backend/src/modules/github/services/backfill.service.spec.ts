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

    service = new BackfillService(
      prisma as unknown as PrismaService,
      githubService as unknown as GitHubService,
      githubApiService as unknown as GitHubApiService,
      commitProcessorQueue as unknown as CommitProcessorQueue,
    );
  });

  it('enqueues only new commits in bulk without calling fetchCommitDetails', async () => {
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
    );
    expect(prisma.repository.update).toHaveBeenCalled();
    expect(result.commitsQueued).toBe(1);
  });
});
