-- Hand-written. A tick claims the loop while it works a step.
ALTER TABLE `self_host_loops` ADD `busy_until` integer;
