import { CommitProcessorQueue } from './commit-processor.queue';
import type { ParsedCommitData } from '../dto/webhook-payload.dto';

describe('CommitProcessorQueue', () => {
  let queueService: CommitProcessorQueue;
  let addBulk: jest.Mock;

  beforeEach(() => {
    queueService = new CommitProcessorQueue();
    addBulk = jest.fn().mockImplementation((items: Array<{ opts?: { jobId?: string } }>) =>
      Promise.resolve(items.map((item) => ({ id: item.opts?.jobId }))),
    );
    (queueService as unknown as { commitQueue: { addBulk: jest.Mock } }).commitQueue = {
      addBulk,
    };
  });

  it('skips addBulk when commit list is empty', async () => {
    const jobs = await queueService.addCommitJobs([], 'repo-1', 'org-1');

    expect(jobs).toEqual([]);
    expect(addBulk).not.toHaveBeenCalled();
  });

  it('queues commits via addBulk with deterministic jobIds', async () => {
    const commits: ParsedCommitData[] = ['sha-1', 'sha-2'].map((sha) => ({
      sha,
      message: `msg-${sha}`,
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
    }));

    const jobs = await queueService.addCommitJobs(commits, 'repo-1', 'org-1');

    expect(addBulk).toHaveBeenCalledTimes(1);
    expect(addBulk).toHaveBeenCalledWith([
      {
        name: 'commit-sha-1',
        data: {
          type: 'process_commit',
          commit: commits[0],
          repositoryId: 'repo-1',
          organizationId: 'org-1',
        },
        opts: { jobId: 'commit-sha-1-repo-1' },
      },
      {
        name: 'commit-sha-2',
        data: {
          type: 'process_commit',
          commit: commits[1],
          repositoryId: 'repo-1',
          organizationId: 'org-1',
        },
        opts: { jobId: 'commit-sha-2-repo-1' },
      },
    ]);
    expect(jobs).toHaveLength(2);
  });

  it('propagates isBackfill option into job data when provided', async () => {
    const commit: ParsedCommitData = {
      sha: 'sha-backfill',
      message: 'msg',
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
    };

    await queueService.addCommitJobs([commit], 'repo-1', 'org-1', { isBackfill: true });

    expect(addBulk).toHaveBeenCalledWith([
      {
        name: 'commit-sha-backfill',
        data: {
          type: 'process_commit',
          commit,
          repositoryId: 'repo-1',
          organizationId: 'org-1',
          isBackfill: true,
        },
        opts: { jobId: 'commit-sha-backfill-repo-1' },
      },
    ]);
  });
});
