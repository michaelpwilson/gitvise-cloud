-- The commit a review comment's line number is of, so that a suggestion can be followed after later commits.
ALTER TABLE `pull_request_comments` ADD `commit_sha` text;
