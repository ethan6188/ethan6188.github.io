---
title: "用户改口后，CPM-o Desktop 做了什么？"
date: 2026-12-28T16:50:00+08:00
draft: false
isCJKLanguage: true
tags: ["CPM-o Desktop", "Voice Agents", "Tool Calling"]
categories: ["系统设计"]
description: "读 CPM-o Desktop 源码，追踪一次改口如何拦住旧答案、并行工具如何按序写回，以及语音连接切换时谁来接收迟到的结果。"
---

[CPM-o Desktop](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/README.zh-CN.md) 是 OpenBMB 为 MiniCPM-o 5.5 开发的开源桌面智能体框架。你可以和它说话、共享屏幕，也可以在它查资料、操作工具的过程中插话，随时修改要求。

这给系统设计带来一个难题。**对话随时会变，任务却可能要跑很久。** 如果助手每次都要等工具返回才能听下一句话，用户就错过了纠正它的时机。

## 前台保持对话，后台执行任务 {#architecture}

桌面客户端负责采集音视频、播放语音和展示进度。本机的 Node.js 进程负责连接模型、调度工具、管理任务。这里的“前台”和“后台”按职责划分，两边都可以接入远程模型。[运行时架构](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/docs/architecture.md)

![桌面客户端与前台模型持续交互。桥接层向后台派发任务和补充指令，后台通过消息总线异步报告进度和结果。](images/cpm-o-desktop/architecture-zh.svg)

**前台负责跟上用户。** 实时模型支持全双工交互，也就是在开口回答时仍能接收用户的声音。它可以直接调用轻量工具，也可以通过 `delegate_task` 把耗时的工作交给后台，自己继续听。

**后台负责把事情做完。** 任务模块（`brain`）调用独立的任务模型拆解步骤、执行工具。遇到需要确认的操作，后台可以向用户提问，桌面端会显示相应的卡片。

**桥接层负责把话和任务对上。** 请求发出时，`interaction-bridge` 判断要新建任务，还是修改已有任务。结果返回时，它从[消息总线](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/services/agent-bus.ts#L121-L154)接收通知，按任务编号找到对应的请求。[委派与订阅源码](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/index.ts#L5308-L5395)

这样一来，用户能在任务完成前改口，后台也能在改口还没处理完时交出答案。两件事撞在一起，助手该听哪一句？

## 一件事，两个调用 {#routing}

> “帮我查一下北京的天气。”
>
> “改成上海。”

第二句话已经到了，系统还在判断用户想改哪件事。偏偏这时，后台把北京的天气查完了。助手要是抢先报出北京的天气，哪怕每个字都听对了，用户也会觉得它没听懂。

[CPM-o Desktop 的一条测试](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/test/delegation-router.test.ts#L542-L562)特意安排了这个先后顺序。它让路由器先别做决定，放行北京的答案，再检查前台收到了几条结果。预期值是 **零**。等路由器确认用户在修改原任务，后台重新作答。最后，后台给前台回了两条消息，只有一条带着天气。

为什么要回两条？沿着这条测试读下去，能看清实时语音助手里三个容易混淆的顺序。用户说话有先后，工具完成有快慢，语音连接还会在任务中途换掉。三者各有一套处理规则。

下文依据 [v0.2.74](https://github.com/OpenBMB/CPM-o-Desktop/releases/tag/v0.2.74) 的 TypeScript 源码和测试用例，图中的延时是测试设定值。

在天气测试里，第一次调用叫 `first`，第二次叫 `modify`。它们各自需要一个答复，却可以指向同一个后台任务。**任务编号回答“在做哪件事”，调用编号回答“这条结果该回给谁”。**

![天气用例的时序。前台收到改口后暂缓提交，北京的答案先到，上海的答案最终通过第二次调用返回。](images/cpm-o-desktop/correction-zh.svg)

启用委派路由后，一句话有五种去向。它可以新建任务、追加要求、回答后台的提问、查询进度，或者取消任务。规则能直接判断时就当场处理。遇到需要异步判断的请求，桥接层做了两件值得分开看的事。[路由入口](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/index.ts#L4869-L4912) · [五种决定](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/index.ts#L4987-L5013)

1. **让判断按到达顺序执行。** `routeChain` 把后一句排在前一句之后。这样，“换成上海”做判断时，就能看到上一句刚创建的任务。排队的是路由判断，前台可以继续收音。
2. **暂缓提交同一会话里的结论。** 桥接层在排队前调用 `holdFinalize`，判定结束后在 `finally` 中释放。此时还不知道改口指向哪个任务，所以等待范围是整个会话。同一会话里，另一件刚做完的事也可能因此晚一点报出结果。

北京的答案就在这段时间里到达。后台模型这一轮没有再请求工具，准备交出结论。代码先等路由判完，再看任务的待处理消息队列。只要“改成上海”已经进队，且还剩推理轮次，北京的答案就作为草稿留在历史里，后台带上新要求再算一轮。[等待与重算逻辑](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/brain/index.ts#L3935-L3955)

把处理结果写回发起调用的那一端，源码里叫“回填”。开头的两条消息各有用处。测试中，`modify` 收到上海的天气，`first` 收到一个表示忽略的确认（`PIPE_IGNORE_ACK`）。前台能据此结束两次调用，用户只需要听一次天气。桥接层还用一份[调用记录](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/pipe-ledger.ts#L47-L86)拦住重复回填。[结果分发](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/index.ts#L5430-L5443)

这个保护有边界。任务已经收尾或到了最后一轮时，后台会[拒绝追加](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/brain/index.ts#L2353-L2376)。如果判定期间用户又明确按下停止，桥接层还会比较停止时间和这句请求的到达时间，避免把先前排队的要求[重新开成一个任务](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/index.ts#L5050-L5077)。

## 三个工具，两种顺序 {#tools}

换一个视角。后台模型在一轮回复里请求了 A、B、C 三个工具。C 最先完成，该不该让用户知道？当然可以。下一轮模型看到的第一条工具结果也应该是 C 吗？

[并行工具测试](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/test/brain-parallel-tools.test.ts#L125-L150)给三个模拟工具分别设置了 150、80、20 毫秒的延时。它检查了两处输出，恰好是相反的顺序。

![三个模拟工具按 A、B、C 发起，完成时按 C、B、A 报告进度，下一轮模型仍按 A、B、C 读取结果。](images/cpm-o-desktop/tools-zh.svg)

这两种顺序服务于不同的读者。**用户关心刚刚发生了什么，模型需要把结果和自己发出的调用对应起来。** CPM-o Desktop 让每个工具完成时立即报告进度，同时把结果存到以原调用位置为下标的数组里。整批都有了结果，再顺着数组写入对话历史。[批次执行代码](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/brain/index.ts#L4181-L4229)

更关键的是，哪些调用能进同一批？

[调度器](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/brain/tool-batches.ts#L23-L71)从左到右扫描，只把连续且允许并行的调用放在一起。假设调用顺序是“读网页、读文件、询问用户、做计算”，前两个可以并发。即使计算也在允许并行的名单里，它仍要排在询问用户之后。`ask_user` 独占一段，前后两批不能跨过它。

这个版本[默认最多同时执行四个调用](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/constants.ts#L415-L434)。需要授权时先逐个询问，再并发执行获准的调用。某个工具抛错，调度器可以在它原来的位置写入失败信息，保留其他工具的结果。

这里有个容易忽略的限制。调度器检查工具名和注册状态，没有分析参数之间的依赖。两个调用即使都在名单里，也可能操作同一个资源。扩充名单前，我会先问一句，交换它们的完成顺序，结果还成立吗？

## 换了连接，谁接收迟到的结果？ {#handoff}

长对话迟早会遇到上下文窗口的上限。假设查天气的任务还在跑，前台模型已经从连接 A 换到了连接 B。此时再把结果发给 `tc_000001`，可能正好发错。

原因很具体。两条连接都可能从 `tc_000001` 开始编号。桥接层在内部给第二代的编号加上后缀 `.g2`。发回原连接时再去掉后缀。**这个后缀能帮程序区分两次调用，却不能让 B 凭空拥有 A 发起的调用。** [调用编号映射](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/tool-call-id.ts#L20-L42)

下面只看一种路径。MiniCPM-o 的纯音频会话满足协议要求、支持独立事件，并开启工具调用和两阶段预热时，系统可以让 B 提前准备。[启用条件](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/index.ts#L2843-L2846)

![A 继续对话，B 加载记忆。交接时后台任务完成，结果暂存，B 确认接管后通过独立事件接收结果。](images/cpm-o-desktop/handoff-zh.svg)

**预热。** A 继续收音和说话。系统记录当前转写读到了哪里，把已有记忆和工具定义交给 B。日志里出现 `prefill_ready`，表示 B 已经准备好，当前连接仍是 A。[预热过程](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/index.ts#L2859-L2906)

**交接。** 等助手说完、用户也安静下来，系统会暂停新输入，处理完已接收的音频，再补上预热期间新增的对话、未完成的调用和需要带过去的结果。这段时间里，后台仍然可以继续查天气。B 确认并通过检查后才接管，这时日志里才会出现 `prefill_promoted`。[交接过程](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/index.ts#L2924-L3003)

最有意思的情况发生在两者之间。交接内容已经整理好，B 还没确认，天气结果刚好回来。它没赶上刚才那份材料，又不能拿 A 的调用编号去回复 B。

[交接测试](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/test/prefill-handoff.test.ts#L135-L151)把确认刻意延后。测试要求 A 此时收不到普通工具结果，B 接管以后恰好收到一条包含天气的**独立事件**。换句话说，B 收到的是“刚才那件事已经有了结果”这条新消息。[发送路径](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/index.ts#L6599-L6616) · [待发结果处理](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/index.ts#L3026-L3033)

还有两个细节值得留意。

- **转写可能晚到。** 用户先说的话，识别结果可能后写入数据库。系统按记录 ID 和行内偏移量补读，避免只按发言时间筛选而漏掉它。[增量读取](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/handoff-delta.ts#L4-L19)
- **发送和确认要分开记。** 系统分别记录结果发给了哪代连接，以及模型端是否已把它纳入输入。如果预热开始时一条结果还没得到确认，即便 A 随后确认了，B 也可能需要补收这条结果。它未必在 B 的记忆快照里。[结果记录](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/handoff-results.ts#L1-L28) · [对应测试](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/test/prefill-handoff.test.ts#L244-L255)

这套机制优先保证交接时的上下文完整。确认异常时，系统会重建备用连接再试，重试期间输入可能一直暂停。衡量连续会话体验，我会同时看交接成功率和用户实际等了多久。[异常交接测试](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/test/prefill-handoff.test.ts#L153-L167)

## “先别说了”和“别再做了” {#stop}

再把查天气换成发邮件。用户刚说“发给北京团队”，随即改口“换成上海”。这次，就算助手最后只念了上海，也不能证明北京团队没收到邮件。

1. [打断口播](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/index.ts#L6847-L6870)会丢弃当前回合残留的语音，让用户接着说。
2. [前台放弃一次委派调用](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/interaction-bridge/index.ts#L4107-L4125)会解除这次调用和任务的关联。默认配置下，即使前台不再等结果，任务也能继续执行。
3. [停止后台任务](https://github.com/OpenBMB/CPM-o-Desktop/blob/v0.2.74/packages/core/src/plugins/brain/index.ts#L3105-L3166)会通知模型和工具中止，等待它们退出或宽限期结束。

已经发出的邮件，靠这三个动作都撤不回来。对发送、付款、删除这类操作，我会在工具执行前核对一次目标、内容和用户最后确认的版本。若执行结果不确定，先查询外部系统的记录，再决定是否重试。这是从上述机制延伸出的设计建议。

读完源码，我最想保留的是开头那条测试的写法。**把最容易出错的先后顺序固定下来，再检查本不该发生的事有没有发生。** 让旧答案抢先生成，检查它有没有传到前台。让慢工具先发起，检查它有没有挡住快工具的进度。让后台恰好在交接时完成，检查结果究竟去了哪条连接。
