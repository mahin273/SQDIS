import { Injectable, Logger } from '@nestjs/common';
import { Octokit } from '@octokit/rest';
import { GitHubCommitDetail, GitHubFileChange } from '../../commits/types';
import { ParsedCommitData } from '../dto/webhook-payload.dto';

const ALLOWED_CODE_EXTENSIONS = /\.(ts|tsx|js|jsx|py|go|java|cpp|c|rb|php|cs)$/i;
const IGNORED_CODE_PATHS =
  /(^|\/)(node_modules|dist|build|\.git|\.github|vendor|__pycache__|tests?|docs|mocks?)(\/|$)|\.(spec|test)\.|(package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/i;
const MAX_BLOB_SIZE_BYTES = 512 * 1024;
const BLOB_FETCH_BATCH_SIZE = 10;

/**
 * Service for interacting with GitHub API
 */
@Injectable()
export class GitHubApiService {
  private readonly logger = new Logger(GitHubApiService.name);

  /**
   * Fetch detailed commit information from GitHub API
   *
   * @param octokit - Authenticated Octokit instance
   * @param owner - Repository owner
   * @param repo - Repository name
   * @param sha - Commit SHA
   * @returns Detailed commit information including file changes
   */
  async fetchCommitDetails(
    octokit: Octokit,
    owner: string,
    repo: string,
    sha: string,
  ): Promise<GitHubCommitDetail> {
    this.logger.debug(`Fetching commit details for ${owner}/${repo}@${sha}`);

    try {
      const response = await octokit.rest.repos.getCommit({
        owner,
        repo,
        ref: sha,
      });

      const { data } = response;

      const commitDetail: GitHubCommitDetail = {
        sha: data.sha,
        author: data.author
          ? {
              login: data.author.login,
              id: data.author.id,
              avatar_url: data.author.avatar_url,
            }
          : null,
        commit: {
          message: data.commit.message,
          author: {
            name: data.commit.author?.name || 'Unknown',
            email: data.commit.author?.email || 'unknown@unknown.com',
            date: data.commit.author?.date || new Date().toISOString(),
          },
          committer: {
            name: data.commit.committer?.name || 'Unknown',
            email: data.commit.committer?.email || 'unknown@unknown.com',
            date: data.commit.committer?.date || new Date().toISOString(),
          },
        },
        stats: {
          additions: data.stats?.additions || 0,
          deletions: data.stats?.deletions || 0,
          total: data.stats?.total || 0,
        },
        files: (data.files || []).map(
          (file): GitHubFileChange => ({
            sha: file.sha || '',
            filename: file.filename,
            status: file.status,
            additions: file.additions,
            deletions: file.deletions,
            changes: file.changes,
            patch: file.patch,
            previous_filename: file.previous_filename,
          }),
        ),
      };

      this.logger.debug(
        `Fetched commit ${sha}: ${commitDetail.stats.additions}+ ${commitDetail.stats.deletions}- in ${commitDetail.files.length} files`,
      );

      return commitDetail;
    } catch (error) {
      this.logger.error(`Failed to fetch commit ${sha}: ${error}`);
      throw error;
    }
  }

  /**
   * Fetch commits with metadata from GitHub listCommits pagination without extra per-commit API calls
   */
  async fetchCommitsList(
    octokit: Octokit,
    owner: string,
    repo: string,
    repositoryFullName: string,
    since?: Date,
    until?: Date,
  ): Promise<ParsedCommitData[]> {
    this.logger.debug(
      `Fetching commit list for ${owner}/${repo}${since ? ` since ${since.toISOString()}` : ''}`,
    );

    try {
      const params: {
        owner: string;
        repo: string;
        per_page: number;
        since?: string;
        until?: string;
      } = {
        owner,
        repo,
        per_page: 100,
      };
      if (since) {
        params.since = since.toISOString();
      }
      if (until) {
        params.until = until.toISOString();
      }

      const commits = await octokit.paginate(octokit.rest.repos.listCommits, params);

      return commits.map((item) => {
        const author = item.commit?.author;
        const committer = item.commit?.committer;
        const rawDate = author?.date || committer?.date;

        return {
          sha: item.sha,
          message: item.commit?.message || '',
          timestamp: rawDate ? new Date(rawDate) : new Date(),
          authorName: author?.name || 'Unknown',
          authorEmail: author?.email || 'unknown@unknown.com',
          committerName: committer?.name || author?.name || 'Unknown',
          committerEmail: committer?.email || author?.email || 'unknown@unknown.com',
          filesAdded: [],
          filesRemoved: [],
          filesModified: [],
          repositoryId: 0,
          repositoryFullName,
          forced: false,
        };
      });
    } catch (error) {
      this.logger.error(`Failed to fetch commits for ${owner}/${repo}: ${error}`);
      throw error;
    }
  }

  /**
   * Fetch commits for a repository within a date range
   *
   * @param octokit - Authenticated Octokit instance
   * @param owner - Repository owner
   * @param repo - Repository name
   * @param since - Start date for commits
   * @param until - End date for commits (optional)
   * @returns Array of commit SHAs
   */
  async fetchCommitsSince(
    octokit: Octokit,
    owner: string,
    repo: string,
    since: Date,
    until?: Date,
  ): Promise<string[]> {
    const commits = await this.fetchCommitsList(
      octokit,
      owner,
      repo,
      `${owner}/${repo}`,
      since,
      until,
    );
    const shas = commits.map((commit) => commit.sha);
    this.logger.debug(`Found ${shas.length} commits since ${since.toISOString()}`);
    return shas;
  }

  /**
   * Fetch code files from the default branch of a repository
   *
   * @param octokit - Authenticated Octokit instance
   * @param owner - Repository owner
   * @param repo - Repository name
   * @param maxFiles - Maximum number of files to retrieve (default: 40)
   * @returns Array of path and base64-decoded content of files
   */
  async fetchRepositoryCodeFiles(
    octokit: Octokit,
    owner: string,
    repo: string,
    maxFiles = 40,
  ): Promise<Array<{ path: string; content: string }>> {
    if (maxFiles <= 0) {
      return [];
    }

    this.logger.debug(`Fetching repository code files for ${owner}/${repo}`);
    try {
      // Fetch default branch metadata and root tree SHA before requesting individual blobs
      const { data: repoInfo } = await octokit.rest.repos.get({
        owner,
        repo,
      });
      const defaultBranch = repoInfo.default_branch || 'main';

      const { data: branchInfo } = await octokit.rest.repos.getBranch({
        owner,
        repo,
        branch: defaultBranch,
      });
      const treeSha = branchInfo.commit.commit.tree.sha;

      const { data: treeInfo } = await octokit.rest.git.getTree({
        owner,
        repo,
        tree_sha: treeSha,
        recursive: 'true',
      });

      if (treeInfo.truncated) {
        this.logger.warn(
          `Git tree response was truncated for ${owner}/${repo}; sampling available source files`,
        );
      }

      const codeFiles = (treeInfo.tree || []).filter(
        (item) =>
          item.type === 'blob' &&
          item.path &&
          item.sha &&
          ALLOWED_CODE_EXTENSIONS.test(item.path) &&
          !IGNORED_CODE_PATHS.test(item.path) &&
          (typeof item.size !== 'number' || item.size <= MAX_BLOB_SIZE_BYTES),
      );

      const selectedFiles = codeFiles.slice(0, maxFiles);
      this.logger.debug(
        `Selected ${selectedFiles.length} files from ${owner}/${repo} for AST analysis`,
      );

      const results: Array<{ path: string; content: string }> = [];

      for (let i = 0; i < selectedFiles.length; i += BLOB_FETCH_BATCH_SIZE) {
        const batch = selectedFiles.slice(i, i + BLOB_FETCH_BATCH_SIZE);
        const batchResults = await Promise.all(
          batch.map(async (file) => {
            if (!file.sha || !file.path) return null;
            try {
              const { data: blob } = await octokit.rest.git.getBlob({
                owner,
                repo,
                file_sha: file.sha,
              });
              const content = blob.content
                ? Buffer.from(blob.content, 'base64').toString('utf8')
                : '';
              return { path: file.path, content };
            } catch (fileErr) {
              this.logger.warn(`Failed to fetch blob for ${file.path}: ${fileErr}`);
              return null;
            }
          }),
        );
        for (const item of batchResults) {
          if (item) results.push(item);
        }
      }

      return results;
    } catch (error) {
      this.logger.error(`Failed to fetch repository code files for ${owner}/${repo}: ${error}`);
      return [];
    }
  }

  /**
   * Post an automated Pull Request Quality Gate and Technical Debt summary comment
   *
   * @param octokit - Authenticated Octokit instance
   * @param owner - Repository owner
   * @param repo - Repository name
   * @param pullNumber - Pull Request number
   * @param summary - Quality gate and debt summary data
   */
  async postPullRequestQualitySummary(
    octokit: Octokit,
    owner: string,
    repo: string,
    pullNumber: number,
    summary: {
      status: 'PASSED' | 'WARNING' | 'FAILED';
      totalDebtHours: number;
      cognitiveComplexity?: number;
      securityIssuesCount: number;
      violations?: Array<{ rule: string; message: string; severity: string }>;
      quickWins?: string[];
    },
  ): Promise<{ commentId: number }> {
    this.logger.debug(`Posting PR quality summary on ${owner}/${repo}#${pullNumber}`);

    const statusBadge =
      summary.status === 'PASSED'
        ? '[PASSED]'
        : summary.status === 'WARNING'
          ? '[WARNING]'
          : '[FAILED]';

    let commentBody = `### SQDIS Quality Gate: ${statusBadge}\n\n`;
    commentBody += `| Metric | Value |\n| :--- | :--- |\n`;
    commentBody += `| **Technical Debt** | \`${summary.totalDebtHours} hrs\` |\n`;
    if (summary.cognitiveComplexity !== undefined) {
      commentBody += `| **Max Cognitive Complexity** | \`${summary.cognitiveComplexity}\` |\n`;
    }
    commentBody += `| **Security Vulnerabilities** | \`${summary.securityIssuesCount}\` |\n\n`;

    if (summary.violations && summary.violations.length > 0) {
      commentBody += `#### Quality Gate Violations:\n`;
      for (const v of summary.violations) {
        commentBody += `* **[${v.severity}]** \`${v.rule}\`: ${v.message}\n`;
      }
      commentBody += `\n`;
    }

    if (summary.quickWins && summary.quickWins.length > 0) {
      commentBody += `#### Top Quick Wins:\n`;
      for (const win of summary.quickWins) {
        commentBody += `* ${win}\n`;
      }
      commentBody += `\n`;
    }

    commentBody += `*Automated code health report by SQDIS ML Service.*`;

    try {
      const { data } = await octokit.rest.issues.createComment({
        owner,
        repo,
        issue_number: pullNumber,
        body: commentBody,
      });

      this.logger.log(
        `Successfully posted PR quality summary comment #${data.id} on ${owner}/${repo}#${pullNumber}`,
      );
      return { commentId: data.id };
    } catch (error) {
      this.logger.error(`Failed to post PR quality summary comment: ${error}`);
      throw error;
    }
  }
}

