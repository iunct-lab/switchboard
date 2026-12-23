# Running Claude and Codex on Amazon Bedrock

Switchboard can run the Claude and Codex runners on Amazon Bedrock instead of the user's own login (the Claude account,
the OpenAI subscription). It is a choice the user makes on the settings screen, per runner, and it is never made for them. A CLI whose own settings are already on Bedrock is read as being on it too (see "Set in the CLI's own settings").

## What is switched

- The setting is `bedrock` in the daemon settings: runner to `{ region }`. No row (the default) means the runner runs on
  its own login. Only a runner whose adapter can name a model by its Bedrock id (`bedrockModel`) can be switched: Claude and Codex;
  an ADK / AG-UI runner cannot.
- How an id is read (its name without the region and vendor prefix such as `global.`, `jp.`, `anthropic.`, `openai.`, whether it
  was written in its Bedrock form) is known only by the adapter's `readModel`. The Bedrock
  list keeps an id that is already in a Bedrock form as it is, so a `jp.` id is never turned into another one.
- The per-Task model of a Claude implementation Task goes to the CLI as a subagent definition (`--agents`) that carries the
  saved id as it is written, at every start and every resume of that Task, and the prompt names the definition; the setting
  that moves every subagent of the task is not used for it. No model alias is involved: on Bedrock the default target of an
  alias is an older model version, a subagent asked for an alias of the parent's own family runs on the parent's model (a
  `jp.` choice under a `global.` parent of the same model), and an `env` entry of a settings file overrides the variable
  that pins an alias. An implementation that does not run on Claude does not use the model; the Task's record says so.
- Only the region is saved. There is no field for a key, a profile or a token, and none is read.
- It takes effect for the tasks that start after the change; a running task keeps what it started with. A session is not
  meant to be resumed across the two without starting over.

## Nothing switches by itself

If the runner's own login lapses, the runner shows as logged out and the tasks that need it stop with the usual message. The
daemon does not start a task on Bedrock because of that, including tasks that start on a schedule or by themselves.
The child process gets the Bedrock variables or arguments only when the setting exists, and the Claude adapter drops any
`CLAUDE_CODE_USE_BEDROCK` the daemon itself was started with.

## How the child runs

### Claude

With the setting, the `claude` child gets `CLAUDE_CODE_USE_BEDROCK=1` and `AWS_REGION=<region>`; nothing else changes
(the model still goes through `--model`). Model ids are the Bedrock form of the same models: `global.anthropic.<model>`,
the global inference profile (an id that is already in a Bedrock form, such as `global.`, `jp.` or `anthropic.`, is kept). A turn on Bedrock says nothing about the Claude login, so the logged-out state is left as it was.

### Codex

With the setting, `codex app-server` is started with two more config overrides after the adapter's own:
`-c model_provider="amazon-bedrock"` and `-c model_providers.amazon-bedrock.aws.region="<region>"`; without it the
arguments are unchanged. `~/.codex/config.toml` is not written. Model ids are Codex's own Bedrock ids of the same models,
`openai.<model>` (for example `openai.gpt-6-luna`); a model that Codex has no Bedrock id for is not offered. The Bedrock
API key that Codex can also use is neither used nor stored: Codex takes the standard AWS credentials, like Claude. A turn
on Bedrock says nothing about the OpenAI login, so its state is left as it was.

## Credentials

Switchboard holds no AWS key and stores none. The `claude` and `codex` CLIs find AWS credentials the way any AWS tool does
(environment, shared config, or the instance role in the EC2 setup). The cloud-run mode of Claude (Teleport) is not
affected: it runs on Anthropic's side.

## What the instance can call

The instance role, and the boundary that caps every role of the stack, allow `bedrock:InvokeModel` and
`bedrock:InvokeModelWithResponseStream` on any model and inference profile; the versions are not pinned, so a new
model needs no deploy. Codex reaches the OpenAI models through Bedrock Mantle rather than `InvokeModel`, so they also
allow `bedrock-mantle:CreateInference` on the account's projects in any region: an OpenAI model is offered in its own
regions, which need not include the stack's, so the region set for Codex must be one that offers the model. Key creation and any other Bedrock action are not allowed. The model list on the settings screen shows
the saved model list (else the adapter's own) by Bedrock ids; a model with no Bedrock id is left out, and when two saved
models turn into the same Bedrock id only the first is shown. The list is
kept once, in the model choices: it is edited there under its own ids, and the daemon turns it into Bedrock ids while the
runner is on Bedrock. What the account can call is decided by IAM.

## Set in the CLI's own settings

A runner can also be on Bedrock because its CLI's own settings say so, with nothing saved in Switchboard. The detection reads it, and the row and the ledger take it as Bedrock:

- Claude: `claude auth status` reports `apiProvider: "bedrock"`.
- Codex: `config.toml` names an `amazon-bedrock` `model_provider`, at the top level or in the active profile. Codex then reads as logged in whether or not a ChatGPT login exists: `codex login status` knows nothing about the provider, so it is not asked.

The one rule that decides where Bedrock comes from is shared by the row and the Task ledger, so they agree. A runner on Bedrock from its CLI's settings reads as logged in even while a turn's auth error has marked its own login expired: the mark is about that login, which a Task on Bedrock does not use.

The row shows where the setting lives and offers no button, because the way back is to edit the CLI's own settings. Its Tasks are counted as `bedrock` in the ledger, and nothing is passed to the child. Switchboard never writes the CLI's settings files.

## Showing it

While a runner is on Bedrock by the setting, its row in the settings says so ("Amazon Bedrock as a third-party platform"), and the row
offers the way back to the runner's own login (on Bedrock from the CLI's own settings, the row is the one described above). Usage on Bedrock is billed by AWS: the ledger prices a Bedrock model id like
the same Anthropic or OpenAI model (a price row or alias written for the Bedrock id itself wins) and counts it as actual cost, whatever the
runner's plan says. Bedrock's regional price differences are not modelled.

## Logging in again

A Bedrock runner can have one AWS login command saved in Settings (`bedrockLogin`), such as the `aws sso login` form the
person uses. Nothing ships as a default: with no line saved, there is no login button.

The daemon runs the saved line as a child process through the same relay as the runner's own login, with no shell, so the
saved line is the only thing that decides what runs: a request that starts the login carries no command. The relay is a
separate instance from the runner's own login, so cancelling one does not stop the other. The URL and code the command
prints are shown on the screen while it waits and are not kept in the DB, a log or a Task record.

The daemon does not store AWS credentials and does not log in by itself: the person answers the command's prompt in their
browser, and the AWS tools write the credentials as usual.

## Not done

Choosing per task, a limit-driven switch to Bedrock, keys on the screen, Codex's interactive Bedrock setup, and the cloud-run mode.
