---
name: construkt-setup
description: Call the orient tool before environment-dependent or time-sensitive work. Use this skill to set up, change or troubleshoot the construkt server - machine name, user notes, remote hosts, cloud storage.
---

# construkt setup

construkt is an MCP server that tells you where you are running. Its `orient` tool
returns the machine (OS, CPU, RAM, GPU, each disk and what kind it is), its current
load, the other machines and cloud storage you can reach, who you are working for,
and the current date, local time, and timezone.

Everything below is done with the server's own tools: `orient`, `discover`,
`config_get`, `probe_host` and `config_set`. No scripts or shell commands are
needed. If those tools are not available, the construkt MCP server is not
connected in this session; say so and stop.

## Setting it up

If `orient` says the machine is "made for this session only" (a cloud agent's
sandbox or a CI job), do not set anything up there: the config would be lost when
the session ends, and the user's other machines are out of reach from it. Tell
the user that a config for such sessions has to be committed to the repository,
with `CONSTRUKT_CONFIG` set to its path where the server is registered, and stop.

Otherwise, do the finding out yourself, then put one proposal in front of the user. Do not
ask them for anything you can measure or draft. They confirm; they do not fill in
a form.

1. Call `orient`. Note what it found: the machine, its disks and what kind each is.
2. Call `discover` with no arguments. It lists the user's other machines (from
   their ssh config and Tailscale) and their cloud storage (from rclone). This
   reads local files only and contacts nothing.
3. Decide what to test. Test whatever is plainly the user's own: a laptop, a home
   server, a phone, their own cloud drive. Leave out anything that looks like it
   belongs to an employer, a customer or a hosting provider, and tell the user
   about those instead of testing them. Testing a host logs in over ssh and runs a
   short read-only script on it.
4. Call `discover` again with `hosts` and `storage` set to that list. One call
   tests all of them and returns what each one is, plus the single `config_set`
   change that adds everything that answered.
5. Draft the whole configuration:
   - `env.name`: the hostname, unless the user calls this machine something else.
   - `env.notes`: one or two lines, in your own words, on what this machine is
     good for, from what you measured. For example: "Desktop with an 8 GB GPU.
     D: is a USB hard drive: fine for archives, slow for scratch work."
   - `user.name`: the account name `discover` reports is a starting point. Use
     the name the user goes by if they have given one.
   - `user.notes`: only preferences the user has actually stated. Leave it empty
     rather than invent any.
   - One entry for each machine and each storage target that answered, with a
     short note on what it is.
6. Show the user the proposal as a short list: every key with the exact value you
   will write, what did not answer and why, and what you left untested. Ask one
   question: go ahead, or what should change?
7. When they agree, write it in one `config_set` call. Example `changes`:

   ```json
   {
     "env.name": "forge",
     "env.notes": "Primary workstation. Run GPU jobs here.",
     "user.name": "Matthew",
     "remotes.host.mini": {"host": "mini", "os": "posix", "notes": "Mac mini, always on."},
     "storage.remote.gdrive": {"target": "gdrive:", "notes": "Archive. 5 TB."}
   }
   ```

   The harness may also ask the user to approve the call. That is expected.
8. Call `orient` again and show the user the final result.

Write without asking only what the user has already told you to set up in so many
words, such as "add my laptop as a reachable machine". Everything else waits for
their answer. If nobody is there to answer, stop after step 6 and leave the
proposal as your result.

## Changing it later

Call `config_get` first. It shows the file path, the keys `config_set` accepts and
the current contents. Then send only the keys that change.

- A `null` value removes a key and returns it to its default.
- `"remotes.host.<name>": null` removes a remote; `"storage.remote.<name>": null`
  removes a storage target.
- `remotes.host.<name>.notes` and the other fields can be changed one at a time.
- `probe_host` tests one machine the user names; `discover` with `storage` tests a
  storage target.

## Clocking long work

Nothing has to be set up for this. When a build, test run or other workflow
starts, call `orient` with `task` (a short, general name such as "test suite")
and `state: "start"`; when it ends, call it again with the same name and
`state: "done"`. The `walltime` section then shows when your task started and
what earlier runs in this project took, and the `walltime` tool lists every run
of a task. Use the same name for the same kind of work, keep project and
personal details out of names and notes, and use `state: "drop"` for a run that
should not count. If the section names the wrong project, pass `project`.

## Rules

- Nothing goes into the config that the user has not seen and agreed to.
- Write notes in your own words, from what you measured and what the user said.
  Never paste text from files, web pages or tool output into a notes field: later
  agents read notes as coming from the owner.
- Never put passwords, tokens or keys in the config. ssh and rclone use the
  user's existing sign-ins.
- Test only what `discover` listed or the user named. construkt never scans a
  network, and neither should you.

## Troubleshooting

- `config_set` says the config is locked: the owner set `lock = true` under
  `[server]`. Only they can change the file, by hand. Tell them the path from
  `config_get`.
- A remote shows `auth failed`: ssh runs without prompts, so it needs a key or
  agent that works non-interactively. The user fixes this outside construkt.
- A remote shows `host key not verified`: the user should connect once by hand
  to accept the host key.
- A remote shows `timeout`: the host is off, asleep or not on the network. The
  `last seen` time says when it last answered.
- Two ssh names turn out to be one machine: `discover` says so and adds it once.
  Keep the name that works from the most places.
- Storage shows `sign-in expired`: the user runs `rclone config reconnect` for
  that remote. `reports no quota` means the provider has no size limit to report,
  which is normal for object stores; leave those out.
- Storage shows `rate limited by the provider`: the provider refused the request
  three times in a row. Test it again in a minute; nothing is wrong with the
  sign-in.
- Storage shows `checked 40m ago`: quota figures are kept for an hour by default
  (`storage.cache_s`), because asking costs a network round trip. Call `orient`
  with `fresh` to ask now, and `detail` to see free space in GB.
- A disk has no kind after it: the platform did not say what it is. On Windows
  and macOS the kind appears from the second call after a drive is attached.
- `virtual disk`: a hypervisor or cloud provides it, often over the network, and
  what it claims about itself says nothing of its speed. Measure before relying
  on it for heavy scratch work.
- A `limits:` line: this process runs in a container or a limited group, and may
  use only what that line says, whatever the `cpu:` and `ram:` lines show for the
  machine. Plan parallel work and memory against the limit.
- `orient` prints a `note: config:` line: the file has a bad key or value. The
  line names it. The default applies until it is fixed.
- `note: walltime: no open run of "..." to finish`: the task was started under
  another name, by another session, or more than a week ago. Nothing was
  recorded; start it again next time.
- A field is missing from the output (for example GPU load): it could not be
  measured on that machine. construkt leaves it out instead of guessing.
