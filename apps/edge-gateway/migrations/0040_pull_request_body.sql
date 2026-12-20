-- The pull request description. A build's pull request opens with its AI-written summary here, so a reviewer reads what
-- changed, which files, the test result, and the repair rounds without opening the diff first.
ALTER TABLE `pull_requests` ADD `body` text;
