-- What the preview gate saw of a failed preview: the app's last lines, credentials removed. Shown only to writers.
ALTER TABLE `pull_requests` ADD `preview_detail` text;
