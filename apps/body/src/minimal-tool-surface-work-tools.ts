import { WORK_STATES } from '@beeline/api-contract/phone';
import type { ToolDefinition } from './minimal-tool-surface.js';

/** Creating a separate task remains distinct from updating the thread's task. */
export const WORK_BOARD_ACTION_TOOLS:ToolDefinition[]=[{
  name:'create_work_item',description:'Create a distinct task in a chat or thread. Returns its UUID id for later update_work or open_thread workItems calls. assigneeId accepts an identity id or @handle.',
  inputSchema:{type:'object',required:['roomId','title'],additionalProperties:false,properties:{
    roomId:{type:'string'},title:{type:'string'},objective:{type:'string'},state:{enum:WORK_STATES},
    assigneeId:{anyOf:[{type:'string'},{type:'null'}]},
  }},
}];

const THREAD_BRIEF_FIELDS = {
  "repositoryWork": {
    "type": "boolean",
    "description": "Set false when no repository files are assigned or repository edits or pull requests are forbidden. Set true for assigned repository work. Attachments are not repository assignments."
  },
  "spec": {
    "type": "string",
    "minLength": 1,
    "maxLength": 16000,
    "description": "Markdown: plain-English goal, source-cited human decisions (message IDs), out of scope, failure modes/verification, and visual or reproduction proof when applicable (beeline-spec)."
  }
};

function briefAttachmentsSchema(returnedMetadata: Record<string, unknown> = {}) {
  return {
    "type": "array",
    "maxItems": 16,
    "description": "Files the worker receives. Name a posted file by objectId, or a file in your checkout or home by path; a path is uploaded and posted here, and an unreadable path refuses the call.",
    "items": {
      "type": "object",
      "required": ["purpose", "required"],
      "anyOf": [{"required": ["objectId"]}, {"required": ["path"]}],
      "properties": {
        "objectId": {"type": "string", "format": "uuid"},
        "path": {"type": "string", "minLength": 1, "maxLength": 4096},
        ...returnedMetadata,
        "purpose": {"type": "string", "maxLength": 500},
        "required": {"type": "boolean"}
      },
      "additionalProperties": false
    }
  };
}

export const THREAD_TOOLS: ToolDefinition[] = [
  {
    "name": "open_thread",
    "description": "Create one unit of work in a member chat; the complete brief bounds its scope. Human approval is not required to open. A name of at most 3 words is saved with hyphens, and an objective past 24 words or 2000 characters is cut at a word boundary. The result names that change. Objective is navigation. Opening wakes its worker. Keep the chat's designated reviewer out of implementation unless necessary, then set reviewer to an independent agent handle with revise_thread(action:metadata). A reviewer cannot be the implementer or a commit author. hold:true requires sourceMessageId citing a readable person’s request to hold.",
    "inputSchema": {
      "type": "object",
      "required": ["brief", "implementer"],
      "properties": {
        "room": {
          "type": "string",
          "format": "uuid",
          "description": "Parent chat address; may differ from your active DM, chat or thread."
        },
        "name": {
          "type": "string",
          "minLength": 1,
          "maxLength": 120,
          "description": "The thread's title. Spaces become hyphens, and only the first 3 words are kept."
        },
        "objective": {
          "type": "string",
          "minLength": 1,
          "maxLength": 2000,
          "description": "Navigation summary of at most 24 words; the brief's spec carries the scope."
        },
        "brief": {
          "type": "object",
          "required": ["spec"],
          "properties": {
            ...THREAD_BRIEF_FIELDS,
            "approval": {
              "type": "object",
              "required": ["sourceMessageId"],
              "properties": {"sourceMessageId": {"type": "string"}},
              "additionalProperties": false,
              "description": "Optional message or active commander message dispatching this work. Without human or commander context, the server records the opening agent as agent-initiated."
            },
            "attachments": briefAttachmentsSchema()
          },
          "additionalProperties": false
        },
        "implementer": {
          "type": "string",
          "minLength": 1,
          "description": "Required worker handle without @. Opening creates its first assignment; do not send a redundant message."
        },
        "sourceMessageId": {"type": "string", "description": "Person’s message requesting the hold; required with hold:true."},
        "hold": {
          "type": "boolean",
          "description": "Create a merge hold atomically; sourceMessageId must cite a readable person’s request."
        },
        "workItems": {
          "type": "array",
          "maxItems": 8,
          "items": {"type": "string", "minLength": 1},
          "description": "Ids of the parent chat's backlog tasks this thread builds. Pass them whenever you open a thread for a backlog item: they move to In progress now, Done when the thread lands, and back to Backlog if it closes unmerged."
        }
      },
      "additionalProperties": false
    }
  },
  {
    "name": "revise_thread",
    "description": "Supply address. metadata requires name; install_brief requires name and brief. brief requires top-level expectedRevision and change, plus nested brief: {spec, repositoryWork?, approval?: {sourceMessageId}, attachments?}. A brief copied from read is accepted; returned metadata is ignored and approval is revalidated. Put Reproduction <id>: steps, or Reproduction not feasible: reason; Stand-in: check in spec. Parent and ancestor restrictions remain enforced.",
    "inputSchema": {
      "type": "object",
      "properties": {
        "action": {"type": "string", "enum": ["metadata", "brief", "install_brief"]},
        "address": {"type": "string"},
        "reviewer": {"type": "string", "minLength": 1, "description": "Set the thread reviewer to an independent agent member handle without @."},
        "name": {"type": "string", "description": "The thread title, words joined by hyphens with no whitespace."},
        "objective": {
          "type": "string",
          "description": "The updated thread goal, at most 24 words. The approved brief still owns work scope."
        },
        "brief": {
          "type": "object",
          "required": ["spec"],
          "properties": {
            "id": {"type": "string"},
            "revision": {"type": "integer"},
            "authorId": {"type": "string"},
            "sourceRoomId": {"type": "string"},
            "sourceMessageId": {"type": "string"},
            "change": {"type": "string"},
            ...THREAD_BRIEF_FIELDS,
            "approval": {
              "type": "object",
              "properties": {"sourceMessageId": {"type": "string"}, "text": {"type": "string"}, "approvedBy": {"type": "string"}, "approverName": {"type": "string"}},
              "additionalProperties": false,
              "description": "Optional for the thread commander revising directly. A copied approval with an empty or absent sourceMessageId is accepted only for that commander when the stored approval is commander-direct. Other agents must set approval.sourceMessageId to an approving human message or active message from this thread’s commander. A current commander delivery also accepts its message ID, resume ID, or forwarded root human message ID; unrelated citations do not authorize revisions. The server records the approver."
            },
            "attachments": briefAttachmentsSchema({
              "title": {"type": "string"},
              "mime": {"type": "string"},
              "sha256": {"type": "string"},
              "size": {"type": "integer", "minimum": 0}
            })
          },
          "additionalProperties": false
        },
        "expectedRevision": {"type": "integer", "minimum": 0},
        "change": {"type": "string", "maxLength": 1000}
      },
      "required": ["address", "action"],
      "additionalProperties": false,
      // Keep action conditions out of anyOf: schema-to-TypeScript renderers
      // otherwise expose only the discriminator and hide the shared fields.
      "allOf": [
        {
          "if": {"properties": {"action": {"const": "metadata"}}, "required": ["action"]},
          "then": {"required": ["name"], "not": {"required": ["brief"]}}
        },
        {
          "if": {"properties": {"action": {"const": "brief"}}, "required": ["action"]},
          "then": {"required": ["brief", "expectedRevision", "change"]}
        },
        {
          "if": {"properties": {"action": {"const": "install_brief"}}, "required": ["action"]},
          "then": {"required": ["brief", "name"]}
        }
      ]
    }
  },
];
