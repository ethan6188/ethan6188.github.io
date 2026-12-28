---
title: "How CPM-o Desktop Keeps a Stale Answer from Reaching the User"
date: 2026-12-28T16:50:00+08:00
draft: false
tags: ["CPM-o Desktop", "Voice Agents", "Tool Calling"]
categories: ["System Design"]
description: "A source-level tour of CPM-o Desktop through three timing problems: a stale answer, tools that finish out of order, and a result that arrives during a voice session handoff."
---

[CPM-o Desktop](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/README.md) is OpenBMB’s open-source desktop agent framework for MiniCPM-o 5.5. You can talk to it, share your screen, and change your instructions while it looks up information or runs a tool.

A user asks for the weather in Beijing, then says “Make that Shanghai.” The Beijing answer may be ready before the router knows which task the correction belongs to. **CPM-o Desktop lets the background model keep working but holds the final answer until routing finishes.** The user can keep talking during that wait.

## Live conversation and background work {#architecture}

The desktop client captures audio and video, plays speech, and displays progress. A local Node.js process connects to models, schedules tools, and manages tasks. The models can run on remote endpoints. Foreground and background describe responsibilities, independent of where the models run. [Runtime architecture](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/docs/architecture.md)

```mermaid {class="cpmo-diagram"}
flowchart TB
    accTitle: Conversation and execution
    accDescr: Requests flow down, progress and results flow up. The foreground stays responsive while tasks run.
    UI([Desktop client]) <--> F(Real-time model)
    F <-->|Direct| L(Quick tools)
    F -->|Delegate| R(Interaction bridge)
    R -->|Start or update| B(Task model)
    B -.-> M(Message bus)
    M -.-> R
    R -.-> F
    B --> T(Tools)
    B --> S(Subtasks)
    class F,B main
    class R focus
```

**The foreground keeps listening.** The real-time model supports full-duplex audio, meaning it can hear the user while speaking. It can call lightweight tools directly or use `delegate_task` to hand off longer work and keep the conversation going.

**The background runs the task.** A module called `brain` uses a separate model to plan the steps and run tools. When an action needs approval, the background can ask the user and the desktop client displays an approval card.

**The bridge matches each utterance to the right task.** On the way out, `interaction-bridge` decides whether to start a task or update an existing one. On the way back, it listens for notifications on a [message bus](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/services/agent-bus.ts#L121-L154) and matches them to requests by task ID. [Delegation and subscriptions](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/index.ts#L5308-L5395)

Conversation and execution advance independently. The bridge has to resolve the race between a correction and a task that is about to finish.

## A pending correction delays the final answer {#routing}

> “Check the weather in Beijing.”
>
> “Make that Shanghai.”

The second request has arrived. The router is still deciding which task it belongs to when the background model finishes its answer for Beijing. If the assistant reads it aloud now, it can get every word of the transcript right and still sound as though it missed the point.

[A test in CPM-o Desktop](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/test/delegation-router.test.ts#L542-L562) forces exactly this sequence. It stalls the router, releases the Beijing answer, then counts the results sent to the foreground. The expected count is **zero**. Once the router attaches the correction to the original task, the background model tries again. This time the foreground gets two replies. Only one contains the weather.

Each call needs a reply. The original lookup needs to close, and the correction needs the new answer.

The examples follow the TypeScript code and tests in [v0.2.74](https://github.com/OpenBMB/CPM-o-Desktop/releases/tag/v0.2.74). Timing values come from the test fixtures.

In the weather test, the first call is named `first` and the correction is named `modify`. Both need replies. Both can belong to the same task. **The task ID identifies the work. The call ID identifies the request that needs a reply.**

```mermaid {class="cpmo-diagram"}
sequenceDiagram
    accTitle: One task, two calls
    accDescr: The first call closes without a spoken answer. The second returns the Shanghai weather.
    participant F as Foreground
    participant R as Router
    participant B as Task
    F->>R: Beijing weather
    R->>B: Start task
    F->>R: Make it Shanghai
    activate R
    Note over B: Hold draft
    R->>B: Amend task
    deactivate R
    B-->>F: first · Ignore draft
    B->>F: modify · Shanghai weather
```

With delegation routing enabled, a request can start a task, amend one, answer a pending question, query progress, or cancel work. Rules can resolve some requests immediately. When the decision needs to run asynchronously, the bridge takes two precautions. [Dispatch](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/index.ts#L4869-L4912) · [Routing decisions](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/index.ts#L4987-L5013)

1. **Route requests in arrival order.** The bridge chains decisions through `routeChain`. By the time it considers “Make that Shanghai,” it can see the task the first request created. Audio input continues while the decisions wait in line.
2. **Hold final answers in the same session.** Before queuing a decision, the bridge calls `holdFinalize`. It releases the hold in a `finally` block. The router has yet to identify the target task, so the hold applies to the session. An unrelated answer that happens to be ready in that session can also be delayed.

The Beijing answer arrives during that hold. The model has requested no further tools and is ready to finish. The task loop waits for routing, then checks the queue of pending messages. If the correction has landed and the task has another round left, it keeps the Beijing draft in the history and asks the model to try again with the correction. [The wait and retry branch](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/brain/index.ts#L3935-L3955)

That explains the two replies. In the test, `modify` gets the Shanghai weather and `first` gets an acknowledgement telling the foreground to ignore it (`PIPE_IGNORE_ACK`). Both calls can close with just one answer to read aloud. A [call ledger](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/pipe-ledger.ts#L47-L86) guards against closing the same call twice. [Dispatching the replies](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/index.ts#L5430-L5443)

A task already finishing or on its last round [rejects the amendment](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/brain/index.ts#L2353-L2376). If the user pressed Stop while routing was pending, the bridge also compares the stop time with the request's arrival time. That prevents an older correction from [restarting work the user just stopped](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/index.ts#L5050-L5077).

## Report progress in completion order and write results in call order {#tools}

The background model requests tools A, B and C in one turn. C finishes first. The interface can report that progress immediately while the next model request still lists the results in order A, B, C.

[The parallel tools test](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/test/brain-parallel-tools.test.ts#L125-L150) gives its three mock tools delays of 150, 80 and 20 milliseconds. It checks two outputs and expects them in opposite orders.

```mermaid {class="cpmo-diagram"}
flowchart TB
    accTitle: Two orders for three tools
    accDescr: C has the shortest delay and reports first, but still appears last in model input.
    X([Parallel calls]) --> A(A · 150 ms)
    X --> B(B · 80 ms)
    X --> C(C · 20 ms)
    A & B & C --> Y(Report on completion)
    Y --> P([C → B → A])
    Y -->|Batch settled| Z(Write in call order)
    Z --> Q([A → B → C])
    class X main
    class C,P,Q focus
```

The two streams have different readers. **Users want to know what just happened. The model needs to match results to the calls it issued.** As each tool finishes, the runtime reports progress and stores the result in an array indexed by the call's original position. Once the batch settles, it writes those slots into the conversation in order. [Batch execution](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/brain/index.ts#L4181-L4229)

The [scheduler](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/brain/tool-batches.ts#L23-L71) scans from left to right, grouping only consecutive calls eligible for parallel execution. Take a sequence of four calls that read a web page, read a file, ask the user a question, and perform a calculation. The two reads can overlap. Even though the calculator is also on the allowlist, it has to wait. The `ask_user` call occupies a segment of its own.

This version [defaults to four concurrent calls](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/constants.ts#L415-L434). For a batch that needs approvals, the runtime asks for them one at a time before starting the approved work. If one tool throws, its slot can hold a failure message while the others keep their results.

The eligibility check looks at tool names and registration. It doesn't infer dependencies from arguments. Two allowed calls could still touch the same resource. Before adding a tool to that list, I'd ask whether reversing the order of completion could change the outcome.

## A late result reaches the new connection as a standalone event {#handoff}

A long conversation eventually runs up against the model's context limit. Suppose the weather task is still running when the foreground moves from connection A to connection B. Sending the result back to `tc_000001` could now answer the wrong call.

Both connections can start numbering calls at `tc_000001`. Internally, the bridge appends `.g2` to the second generation's ID and strips it when replying on the original connection. **The suffix distinguishes two calls inside the runtime. It can't make B the owner of a call issued by A.** [Call ID mapping](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/tool-call-id.ts#L20-L42)

We'll follow one specific path. In an audio-only MiniCPM-o session with a compatible protocol, standalone events, tool calling and two-stage prefill enabled, the runtime can prepare B ahead of time. [Eligibility check](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/index.ts#L2843-L2846)

```mermaid {class="cpmo-diagram"}
sequenceDiagram
    accTitle: A result during handoff
    accDescr: Dark cells mark the live connection. A late result is delivered to B as a standalone event.
    participant A as Session A
    participant R as Bridge
    participant B as Session B
    R->>B: Load memory
    A-->>R: Keep talking
    B-->>R: Ready
    R->>A: Pause input
    R->>B: Send delta
    Note over R: Hold late result
    B-->>R: Acknowledge
    R->>A: Close
    R->>B: Send event
```

**Warm-up.** A keeps listening and speaking. The runtime records a cursor in the transcript and initializes B with memory and tool definitions. The log entry `prefill_ready` means B is prepared. A is still in charge. [Warm-up](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/index.ts#L2859-L2906)

**Handoff.** Once the assistant has finished speaking and the user has been quiet long enough, the runtime pauses new input and drains the audio it already accepted. It sends B the conversation since the snapshot, open calls, and results that need to carry over. The weather lookup can keep running during this step. Only after B acknowledges the update and passes the remaining checks does the bridge switch connections and log `prefill_promoted`. [Handoff](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/index.ts#L2924-L3003)

The interesting case falls in between. The bridge has already assembled the update. B hasn't acknowledged it yet. Now the weather comes back. It's too late to include it in that update, and replying on B with A's call ID would be invalid.

[The handoff test](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/test/prefill-handoff.test.ts#L135-L151) delays the acknowledgement on purpose. It expects no ordinary tool result on A during that interval. Once B takes over, it should receive exactly one **standalone event** containing the weather. B learns that earlier work has finished without having to match the message to one of its own calls. [Result delivery](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/index.ts#L6599-L6616) · [Pending events](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/index.ts#L3026-L3033)

Two details make this work.

- **Transcripts can arrive late.** Speech recognition can write an earlier utterance after a later one. A row ID and an offset within that row let the bridge pick up text that a timestamp filter could miss. [Reading the delta](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/handoff-delta.ts#L4-L19)
- **Sending and consuming are separate events.** The runtime tracks where it sent each result and whether the model endpoint has included that result in its input. A result awaiting acknowledgement at snapshot time may still need to travel to B, even if A acknowledges it during warm-up. B's snapshot may predate that acknowledgement. [Result ledger](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/handoff-results.ts#L1-L28) · [Test case](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/test/prefill-handoff.test.ts#L244-L255)

This design prioritizes continuity of context. If an acknowledgement is invalid, the runtime can rebuild the standby connection and retry while input stays paused. I'd measure both handoff success and how long the user has to wait. [Failure-path test](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/test/prefill-handoff.test.ts#L153-L167)

## “Stop talking” and “stop working” {#stop}

Replace the weather lookup with an email. The user says “Send it to the Beijing team,” then “Make that Shanghai.” Hearing only “Shanghai” in the final response tells us very little about the contents of the Beijing team's inbox.

1. [Interrupting speech](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/index.ts#L6847-L6870) suppresses residual audio from this turn and lets the user speak.
2. [Abandoning a delegation call](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/index.ts#L4107-L4125) detaches the call from the task. By default, the task can continue even when no foreground call is waiting.
3. [Cancelling the task](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/brain/index.ts#L3105-L3166) signals the model and tools to stop, then waits for them to exit or for a grace period to expire.

None of these actions recalls a delivered email. Stopping a task can prevent later steps, but it cannot undo an action the external service has already accepted.

## Conclusion: leave room for correction before the result takes effect {#conclusion}

CPM-o Desktop puts the wait in three different places. A final answer waits for a pending routing decision. Tool progress appears immediately while the model waits for the batch to settle. A background task keeps running through a handoff while a late result waits for the new connection. **Work can proceed independently until a decision could expose the user to a stale result.**

That choice has costs. A correction can delay unrelated answers in the same session, and a handoff retry can pause input. I would track how often the assistant speaks a stale answer after a correction alongside how long users wait during handoffs. Judged on time to first word alone, the assistant that blurts out the Beijing forecast might win.

For an assistant that operates a computer, I would move the check to the point where a tool acts. Changing an email recipient should invalidate the previous approval. Check the recipient and message against the approved version before sending. If delivery is uncertain, inspect the sent folder before retrying. These are recommendations for the execution layer. **For weather, the last chance to correct a mistake comes before speaking. For email, it comes before pressing Send.**

## Q&A {#qa}

### Can holding an answer make the assistant feel slower? {#latency}

**Yes. The team explicitly weighed that delay against the cost of answering a request the user had just corrected.** A [source comment](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/brain/index.ts#L2183-L2188) explains the risk. If the Beijing answer goes out first, the original task may close. By the time the router recognizes “Make that Shanghai” as a correction, it may have to start another task. The user hears a stale answer and waits for a second lookup.

**Only the time left on the routing decision delays submission.** Suppose routing takes 800 ms from the moment the correction arrives and the Beijing answer is ready after 300 ms. The draft waits 500 ms. If routing finishes first, there’s no extra wait at submission. Looking up the Shanghai forecast takes additional time.

The team [tries rules before calling a model](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/brain/router-config.ts#L89-L93). Clear corrections can go straight through. The earlier test deliberately stalls the router to reproduce the race. A correction in everyday use may need no model inference for routing.

The [configuration comments](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/brain/router-config.ts#L27-L31) explain the timeout budget. Routing inherits the task model by default. With extended thinking disabled, the team observed roughly 2–3 seconds per decision on GLM-5.2, so they allowed five seconds. On a faster 9B-class model they recorded a 95th percentile near one second and suggested a timeout of about two seconds. Those figures describe routing under particular configurations, not end-to-end voice latency.

[If the model times out, the router falls back to rules](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/brain/router-config.ts#L129-L134). A [single hold on a final answer](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/brain/index.ts#L2203-L2225) also has a limit, six seconds by default. The timers can overlap. One cost remains. Until routing finishes, the system doesn't know which task the user meant to change, so another completed task in the same session may have to wait too.
