# LFPDebug 面板

编辑器调试工具：控制台输入 `LFPDebug` 打开/关闭 dockable Nomad Tab（`FLFPDebugPanel`，基于 SlateIM）。

## 结构

- 顶层：SlateIM 多 Tab（`BeginTabGroup` / `BeginTabStack`）
- 页签：
  - **AI 调试**：从 `/Game/DataTables/AICharacterTemplate` 读取 RowName；**Spawn AI** 在 PIE 下执行 `GMSpawnAI <RowName>`
  - **PlayerCharacter**
    - **Animation**：逻辑对齐 `UI_Debug_Animation`——读本地玩家 `ULFPHumanoid_AnimInstance::GetDebugAnimDetail()`；富文本样式用 `DebugRichTextStyle`
    - **Affix**：逻辑对齐 `UI_Debug_Affixes`——遍历 `GetAffixManagerComponent()->GetAllAffixes()`，拼 `⚪ Name - Desc`（叠层带 `<Num>`）；富文本样式用 `ItemDetailsTextStyle`
    - **Ability**：逻辑对齐 `UI_Debug_Ability`（`/Game/Blueprints/UI/DebugPanels/UI_Debug_Ability`）——两列表格，白字/异常态红字/绿字：
      - `WorldTime`：`GetWorld()->GetTimeSeconds()`
      - `Forbid Interrupt`：`min(0,100, SkillComponent->ForbidInterruptUntil - Now)`；`SkillComponent->IsAllowInterrupt()` 为假时红字
      - `Forbid Attack`：`ALFPCharacter::GetInputDisableUntil(EInputType::Attack) - Now`（Clamp 到 `[0,100]`）；`IsInputTypeEnabled(Attack)` 为假时红字
      - `Forbid Move`：同上但取 `EInputType::Move`；原版 UMG 未绑定颜色，始终白字
      - `New Attack input`：`SkillComponent->HasNewAttackInput()`，为真时绿字
      - 为暴露 `InputDisableUntil`（原 `protected`）与 `NewAttackInputTs`，在 `ALFPCharacter` 新增 `GetInputDisableUntil(EInputType)`、在 `ULFPSkillComponent` 新增 `GetNewAttackInputTs()` 只读访问器

## 富文本

SlateIM 无内置 RichText，面板内用持久化 `SRichTextBlock` + `FRichTextStyleRow` DataTable 样式集，经 `SlateIM::Widget` 嵌入。

## 代码

- `LFP/Source/LFP/Debug/LFPDebugPanel.h|.cpp`
- 仅 Editor target 编译（依赖 `SlateIM`）
