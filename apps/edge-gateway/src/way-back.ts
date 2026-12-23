/**
 * Way back only. Cloudflare will not deploy a script that no longer exports a Durable Object class which already has a
 * namespace. These classes came with v0.1.0; this older gateway never calls them.
 */
import { DurableObject } from 'cloudflare:workers';
import { GitViseSandbox } from '@galelight/adapter-cloudflare';

export class CollabDocumentDO extends DurableObject {}
export class GitViseTestSandbox extends GitViseSandbox {}
