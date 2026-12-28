---
title: "CPM-o Desktop 的实时交互设计：让改口赶在旧答案之前"
date: 2026-12-28T16:50:00+08:00
draft: false
isCJKLanguage: true
tags: ["CPM-o Desktop", "Voice Agents", "Tool Calling"]
categories: ["系统设计"]
description: "从一次天气查询读懂 CPM-o Desktop 如何处理用户改口、并行调用和跨连接结果，以及为什么拦住旧答复仍不足以防止误操作。"
---

[CPM-o Desktop](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/README.zh-CN.md) 是 OpenBMB 为 MiniCPM-o 5.5 开发的开源桌面智能体框架。你可以和它说话、共享屏幕，也可以在它查资料、操作工具的过程中插话，随时修改要求。

用户说完“查北京天气”，紧接着改口“换成上海”。后台可能先查完北京，前台才弄清楚第二句话改的是哪项任务。**CPM-o Desktop 允许后台继续计算，但在新指令的去向明确前，先扣住即将提交的答案。** 这个等待发生在提交结果时，用户仍然可以接着说。

## 前台保持对话，后台执行任务 {#architecture}

桌面客户端负责采集音视频、播放语音和展示进度。本机的 Node.js 进程负责连接模型、调度工具、管理任务。这里的“前台”和“后台”按职责划分，两边都可以接入远程模型。[运行时架构](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/docs/architecture.md)

```mermaid {class="cpmo-diagram"}
flowchart TB
    accTitle: 实时对话与后台任务
    accDescr: 向下是任务请求，向上是进度和结果。前台持续听说，后台独立执行。
    UI([桌面客户端]) <--> F(前台实时模型)
    F <-->|直调| L(轻量工具)
    F -->|委派| R(交互桥接层)
    R -->|新建或修改| B(后台任务模型)
    B -.-> M(消息总线)
    M -.-> R
    R -.-> F
    B --> T(工具)
    B --> S(子任务)
    class F,B main
    class R focus
```

**前台负责跟上用户。** 实时模型支持全双工交互，也就是在开口回答时仍能接收用户的声音。它可以直接调用轻量工具，也可以通过 `delegate_task` 把耗时的工作交给后台，自己继续听。

**后台负责把事情做完。** 任务模块（`brain`）调用独立的任务模型拆解步骤、执行工具。遇到需要确认的操作，后台可以向用户提问，桌面端会显示相应的卡片。

**桥接层负责把话和任务对上。** 请求发出时，`interaction-bridge` 判断要新建任务，还是修改已有任务。结果返回时，它从[消息总线](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/services/agent-bus.ts#L121-L154)接收通知，按任务编号找到对应的请求。[委派与订阅源码](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/index.ts#L5308-L5395)

前后台各自推进，用户改口和后台完成任务就可能发生在同一时刻。桥接层需要在这两件事之间确定先后。

## 改口先到，旧答案暂缓提交 {#routing}

> “帮我查一下北京的天气。”
>
> “改成上海。”

假设北京的答案已经生成，路由器还没判断出“改成上海”是在修改原任务。此时直接播报，助手就会准确地回答一个用户已经放弃的问题。

[CPM-o Desktop 的一条测试](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/test/delegation-router.test.ts#L542-L562)特意安排了这个先后顺序。它让路由器先别做决定，放行北京的答案，再检查前台收到了几条结果。预期值是 **零**。等路由器确认用户在修改原任务，后台重新作答。最后，后台给前台回了两条消息，只有一条带着天气。

两条消息分别对应两次调用。第一次查询需要结束，第二次修改需要拿到新答案。

下文依据 [v0.2.74](https://github.com/OpenBMB/CPM-o-Desktop/releases/tag/v0.2.74) 的 TypeScript 源码和测试用例，图中的延时是测试设定值。

测试把两次调用分别命名为 `first` 和 `modify`，两者都指向同一个后台任务。**任务编号标识正在做的事，调用编号决定结果发给谁。**

```mermaid {class="cpmo-diagram"}
sequenceDiagram
    accTitle: 一次改口，两个调用
    accDescr: 用户改口，后台等路由完成后重算。只有第二次调用返回天气。
    participant F as 前台
    participant R as 路由器
    participant B as 后台任务
    F->>R: 查北京天气
    R->>B: 新建任务
    F->>R: 改成上海
    activate R
    Note over B: 暂缓提交
    R->>B: 更新原任务
    deactivate R
    B-->>F: first · 忽略旧答复
    B->>F: modify · 返回上海天气
```

启用委派路由后，一句话有五种去向。它可以新建任务、追加要求、回答后台的提问、查询进度，或者取消任务。规则能直接判断时就当场处理。遇到需要异步判断的请求，桥接层做了两件值得分开看的事。[路由入口](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/index.ts#L4869-L4912) · [五种决定](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/index.ts#L4987-L5013)

1. **让判断按到达顺序执行。** `routeChain` 把后一句排在前一句之后。这样，“换成上海”做判断时，就能看到上一句刚创建的任务。排队的是路由判断，前台可以继续收音。
2. **暂缓提交同一会话里的结论。** 桥接层在排队前调用 `holdFinalize`，判定结束后在 `finally` 中释放。此时还不知道改口指向哪个任务，所以等待范围是整个会话。同一会话里，另一件刚做完的事也可能因此晚一点报出结果。

北京的答案就在这段时间里到达。后台模型这一轮没有再请求工具，准备交出结论。代码先等路由判完，再看任务的待处理消息队列。只要“改成上海”已经进队，且还剩推理轮次，北京的答案就作为草稿留在历史里，后台带上新要求再算一轮。[等待与重算逻辑](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/brain/index.ts#L3935-L3955)

把处理结果写回发起调用的那一端，源码里叫“回填”。开头的两条消息各有用处。测试中，`modify` 收到上海的天气，`first` 收到一个表示忽略的确认（`PIPE_IGNORE_ACK`）。前台能据此结束两次调用，用户只需要听一次天气。桥接层还用一份[调用记录](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/pipe-ledger.ts#L47-L86)拦住重复回填。[结果分发](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/index.ts#L5430-L5443)

这个保护有边界。任务已经收尾或到了最后一轮时，后台会[拒绝追加](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/brain/index.ts#L2353-L2376)。如果判定期间用户又明确按下停止，桥接层还会比较停止时间和这句请求的到达时间，避免把先前排队的要求[重新开成一个任务](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/index.ts#L5050-L5077)。

## 进度按完成顺序报告，结果按调用顺序写回 {#tools}

后台模型依次请求 A、B、C 三个工具，C 最先完成。界面可以马上报告 C 的进度，下一轮模型仍按 A、B、C 的顺序读取结果。

[并行工具测试](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/test/brain-parallel-tools.test.ts#L125-L150)给三个模拟工具分别设置了 150、80、20 毫秒的延时。它检查了两处输出，恰好是相反的顺序。

```mermaid {class="cpmo-diagram"}
flowchart TB
    accTitle: 工具完成与结果写回
    accDescr: 模拟延时依次是 150、80 和 20 毫秒。C 最早完成，在下一轮模型输入中仍排第三。
    X([并行调用]) --> A(A · 150 ms)
    X --> B(B · 80 ms)
    X --> C(C · 20 ms)
    A & B & C --> Y(按完成顺序报告进度)
    Y --> P([C → B → A])
    Y -->|整批结束| Z(按调用顺序写回)
    Z --> Q([A → B → C])
    class X main
    class C,P,Q focus
```

这两种顺序服务于不同的读者。**用户关心刚刚发生了什么，模型需要把结果和自己发出的调用对应起来。** CPM-o Desktop 让每个工具完成时立即报告进度，同时把结果存到以原调用位置为下标的数组里。整批都有了结果，再顺着数组写入对话历史。[批次执行代码](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/brain/index.ts#L4181-L4229)

[调度器](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/brain/tool-batches.ts#L23-L71)从左到右扫描，只把连续且允许并行的调用放在一起。假设调用顺序是“读网页、读文件、询问用户、做计算”，前两个可以并发。即使计算也在允许并行的名单里，它仍要排在询问用户之后。`ask_user` 独占一段，前后两批不能跨过它。

这个版本[默认最多同时执行四个调用](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/constants.ts#L415-L434)。需要授权时先逐个询问，再并发执行获准的调用。某个工具抛错，调度器可以在它原来的位置写入失败信息，保留其他工具的结果。

调度器检查工具名和注册状态，无法从调用参数中推断依赖关系。两个获准并行的调用仍可能操作同一份资源。如果交换执行顺序会改变结果，就应该把它们分开执行。

## 连接切换后，迟到的结果以独立事件送达 {#handoff}

长对话迟早会遇到上下文窗口的上限。假设查天气的任务还在跑，前台模型已经从连接 A 换到了连接 B。此时再把结果发给 `tc_000001`，可能正好发错。

原因很具体。两条连接都可能从 `tc_000001` 开始编号。桥接层在内部给第二代的编号加上后缀 `.g2`。发回原连接时再去掉后缀。**这个后缀能帮程序区分两次调用，却不能让 B 凭空拥有 A 发起的调用。** [调用编号映射](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/tool-call-id.ts#L20-L42)

下面只看一种路径。MiniCPM-o 的纯音频会话满足协议要求、支持独立事件，并开启工具调用和两阶段预热时，系统可以让 B 提前准备。[启用条件](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/index.ts#L2843-L2846)

```mermaid {class="cpmo-diagram"}
sequenceDiagram
    accTitle: 交接期间到达的结果
    accDescr: 深色底标记服务中的连接。交接期间到达的结果在 B 接管后作为独立事件送达。
    participant A as 连接 A
    participant R as 桥接层
    participant B as 连接 B
    R->>B: 加载记忆
    A-->>R: 继续对话
    B-->>R: 预热就绪
    R->>A: 暂停输入
    R->>B: 补齐增量
    Note over R: 暂存迟到的结果
    B-->>R: 确认接收
    R->>A: 关闭
    R->>B: 发送独立事件
```

**预热。** A 继续收音和说话。系统记录当前转写读到了哪里，把已有记忆和工具定义交给 B。日志里出现 `prefill_ready`，表示 B 已经准备好，当前连接仍是 A。[预热过程](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/index.ts#L2859-L2906)

**交接。** 等助手说完、用户也安静下来，系统会暂停新输入，处理完已接收的音频，再补上预热期间新增的对话、未完成的调用和需要带过去的结果。这段时间里，后台仍然可以继续查天气。B 确认并通过检查后才接管，这时日志里才会出现 `prefill_promoted`。[交接过程](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/index.ts#L2924-L3003)

最有意思的情况发生在两者之间。交接内容已经整理好，B 还没确认，天气结果刚好回来。它没赶上刚才那份材料，又不能拿 A 的调用编号去回复 B。

[交接测试](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/test/prefill-handoff.test.ts#L135-L151)把确认刻意延后。测试要求 A 此时收不到普通工具结果，B 接管以后恰好收到一条包含天气的**独立事件**。换句话说，B 收到的是“刚才那件事已经有了结果”这条新消息。[发送路径](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/index.ts#L6599-L6616) · [待发结果处理](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/index.ts#L3026-L3033)

还有两个细节值得留意。

- **转写可能晚到。** 用户先说的话，识别结果可能后写入数据库。系统按记录 ID 和行内偏移量补读，避免只按发言时间筛选而漏掉它。[增量读取](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/handoff-delta.ts#L4-L19)
- **发送和确认要分开记。** 系统分别记录结果发给了哪代连接，以及模型端是否已把它纳入输入。如果预热开始时一条结果还没得到确认，即便 A 随后确认了，B 也可能需要补收这条结果。它未必在 B 的记忆快照里。[结果记录](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/handoff-results.ts#L1-L28) · [对应测试](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/test/prefill-handoff.test.ts#L244-L255)

这套机制优先保证交接时的上下文完整。确认异常时，系统会重建备用连接再试，重试期间输入可能一直暂停。衡量连续会话体验，我会同时看交接成功率和用户实际等了多久。[异常交接测试](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/test/prefill-handoff.test.ts#L153-L167)

## 打断语音、取消任务和撤销操作是三件事 {#stop}

再把查天气换成发邮件。用户刚说“发给北京团队”，随即改口“换成上海”。这次，就算助手最后只念了上海，也不能证明北京团队没收到邮件。

1. [打断口播](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/index.ts#L6847-L6870)会丢弃当前回合残留的语音，让用户接着说。
2. [前台放弃一次委派调用](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/index.ts#L4107-L4125)会解除这次调用和任务的关联。默认配置下，即使前台不再等结果，任务也能继续执行。
3. [停止后台任务](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/brain/index.ts#L3105-L3166)会通知模型和工具中止，等待它们退出或宽限期结束。

这三个动作都撤不回已经送达的邮件。停止指令可以阻止后续步骤，却无法改变外部系统已经接受的操作。

## 结论：在结果生效前，给用户一次纠正的机会 {#conclusion}

CPM-o Desktop 把等待放在了三个不同的位置。用户改口时，后台等路由判完再提交答案。多个工具并发时，界面先报进度，模型等整批结束再读结果。语音连接切换时，后台照常工作，迟到的结果等新连接接管后再送达。**可以先做的工作继续做，可能把旧结果交给用户的那一步才需要等。**

这套设计有代价。一次改口可能短暂拖慢同一会话里的其他答复，交接重试也可能让输入暂停。我会把“改口后仍播报旧答案的比例”和“交接期间用户等了多久”放在一起看。单看首字延迟，抢先说出北京天气的版本甚至可能得分更高。

对于能实际操作电脑的助手，我会把同样的检查前移到工具执行前。以发邮件为例，用户修改收件人后，旧的发送确认应立即失效。发送前重新核对收件人和正文，发送结果不确定时先查发件记录，再决定是否重试。这是我对执行层的设计建议。**查天气时，最后的纠正机会在播报之前。发邮件时，它在点击发送之前。**

## Q&A {#qa}

### 暂缓提交会让用户觉得回答变慢吗？ {#latency}

**会。团队明确考虑过这种延迟，最终选择让已经生成的答案等一等，给刚到的纠正指令留出时间。** [源码注释](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/brain/index.ts#L2183-L2188)解释了原因。如果北京的答案先提交，原任务就可能已经结束。等路由器认出“改成上海”是对原任务的修改，系统可能得另开任务。用户先听到一条过时的答案，还要再等一次查询。

**答案生成时，路由还要多久才能判完，提交就要多等多久。** 假设从用户改口算起，路由判断需要 800 毫秒，北京的答案还要 300 毫秒才能生成，那么答案就会被暂扣 500 毫秒。反过来，如果路由先判完，提交时就不用再等。重新查询上海天气的时间另算。

为了缩短这段等待，团队把[规则判断放在模型之前](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/brain/router-config.ts#L89-L93)。像“改成……”这样意图清楚的指令，规则有把握就直接处理。前文的测试故意让路由器迟迟不给结论，以便复现冲突。实际使用中，并非每次改口都会触发模型推理。

团队在[配置注释](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/brain/router-config.ts#L27-L31)里也交代了超时设置的依据。默认复用任务模型，GLM-5.2 关闭深度思考后，一次判定仍需约 2–3 秒，因此默认留出 5 秒。换用较快的 9B 级模型时，他们记录的判定耗时 P95 约为 1 秒，建议把超时缩短到 2 秒左右。这些数字描述的是团队特定配置下的路由耗时，不能直接当作用户听到答复前的等待时间。

[判定超时后，系统回退到规则](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/brain/router-config.ts#L129-L134)。后台[单次等待](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/brain/index.ts#L2203-L2225)也有上限，默认 6 秒，两个计时器可以重叠。这项设计仍有代价。路由判完之前，系统还不知道用户改的是哪件事，同一会话里其他已经做完的任务也可能晚一点才报出结果。
