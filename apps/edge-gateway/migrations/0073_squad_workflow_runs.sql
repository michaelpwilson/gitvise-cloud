-- A test run the squad made of its own build branch. It is shown with its log and is never an official check.
ALTER TABLE `workflow_runs` ADD `run_by_squad` integer DEFAULT false NOT NULL;
