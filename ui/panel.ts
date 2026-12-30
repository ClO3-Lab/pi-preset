/** 单层工作模式选择面板。只返回选中的预设名；写盘与会话规则一律交给 runtime。 */
import { SelectList, truncateToWidth, type SelectItem } from "@earendil-works/pi-tui";
import { getSelectListTheme, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

const TITLE = "工作模式";
const DEFAULT_DESCRIPTION = "保持 pi 原有配置";
const FOOTER = "↑↓ 选择  Enter 应用  Esc 取消";
const CURRENT_MARK = "● 当前";
const MAX_VISIBLE = 14;

function descriptionFor(name: string, descriptions?: ReadonlyMap<string, string>): string | undefined {
  if (name === "default") return DEFAULT_DESCRIPTION;
  const raw = descriptions?.get(name);
  if (typeof raw !== "string" || raw.trim().length === 0) return undefined;
  return raw;
}

/**
 * 打开单层工作模式面板。Enter 返回预设名，Esc/Ctrl+C 返回 undefined。
 * 不写盘、不 notify、不修改会话状态；取消无副作用。
 */
export async function openPresetPanel(
  ctx: ExtensionCommandContext,
  names: string[],
  current: string,
  descriptions?: ReadonlyMap<string, string>,
): Promise<string | undefined> {
  if (names.length === 0) return undefined;
  const items: SelectItem[] = names.map((name) => ({
    value: name,
    label: name === current ? `${name}  ${CURRENT_MARK}` : name,
    description: descriptionFor(name, descriptions),
  }));
  const selected = Math.max(0, names.indexOf(current));

  return await ctx.ui.custom<string | undefined>((tui, _theme, _kb, done) => {
    const list = new SelectList(items, Math.min(items.length, MAX_VISIBLE), getSelectListTheme());
    list.setSelectedIndex(selected);
    list.onSelect = (item) => done(item.value);
    list.onCancel = () => done(undefined);

    return {
      render(width: number): string[] {
        const safeWidth = Math.max(1, width);
        const title = truncateToWidth(TITLE, safeWidth, "…");
        const body = list.render(safeWidth).map((line) => truncateToWidth(line, safeWidth, ""));
        const footer = truncateToWidth(FOOTER, safeWidth, "…");
        return [title, ...body, footer];
      },
      invalidate: () => list.invalidate(),
      handleInput: (data: string) => {
        list.handleInput(data);
        tui.requestRender();
      },
    };
  });
}
