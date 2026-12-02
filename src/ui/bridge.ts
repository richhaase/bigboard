import { App } from "@modelcontextprotocol/ext-apps";
import type { SelectionContext } from "../core/board";
import type { PanelWorkspace } from "../core/collection";
import { panelDataFromHtml, parsePanelData } from "../core/panel-data";
import { BOARD_RESOURCE_URI, type PanelTool, type PanelToolArgs } from "../core/panel-protocol";
import { SECOND } from "../core/time";
import { APP_VERSION } from "../core/version";
import type { BoardBridge, BridgeHandlers, ToolResult } from "./bridge-contract";

const REFRESH_CALL_TIMEOUT = 180 * SECOND;
const CALL_TIMEOUT = 30 * SECOND;
const RELOAD_TIMEOUT = 15 * SECOND;

import type { PanelDataSource } from "./fallback";

export class McpBoardBridge implements BoardBridge, PanelDataSource {
  private app = new App({ name: "BigBoard", version: APP_VERSION }, {});

  async connect({ onResult, onTeardown }: BridgeHandlers): Promise<void> {
    this.app.ontoolresult = onResult;
    this.app.onteardown = () => {
      onTeardown?.();
      return {};
    };
    this.app.onhostcontextchanged = context => {
      if (context.theme) document.documentElement.dataset.theme = context.theme;
    };
    await this.app.connect();
    const context = this.app.getHostContext();
    if (context?.theme) document.documentElement.dataset.theme = context.theme;
  }

  callTool<K extends PanelTool>(name: K, args: PanelToolArgs[K]): Promise<ToolResult> {
    return this.app.callServerTool(
      { name, arguments: args },
      { timeout: name === "refresh_sources" ? REFRESH_CALL_TIMEOUT : CALL_TIMEOUT },
    ) as Promise<ToolResult>;
  }

  embedded(): PanelWorkspace | null {
    return parsePanelData(document.getElementById("bigboard-data")?.textContent);
  }

  async reload(): Promise<PanelWorkspace | null> {
    const resource = await this.app.readServerResource(
      { uri: BOARD_RESOURCE_URI },
      { timeout: RELOAD_TIMEOUT },
    );
    const content = resource.contents.find(item => item.uri === BOARD_RESOURCE_URI);
    return content && "text" in content ? panelDataFromHtml(content.text) : null;
  }

  async updateContext(context: SelectionContext): Promise<void> {
    const supported = this.app.getHostCapabilities()?.updateModelContext;
    if (supported?.structuredContent) {
      await this.app.updateModelContext({ structuredContent: { ...context } });
    } else if (supported?.text) {
      await this.app.updateModelContext({
        content: [
          {
            type: "text",
            text: `BigBoard selected scope:\n${JSON.stringify(context)}`,
            annotations: { audience: ["assistant"] },
          },
        ],
      });
    } else throw new Error("This host cannot receive BigBoard selection context.");
  }

  async sendMessage(text: string): Promise<void> {
    const result = await this.app.sendMessage({ role: "user", content: [{ type: "text", text }] });
    if (result.isError)
      throw new Error("The conversation did not accept the selection. Try again.");
  }

  async close(): Promise<void> {
    await this.app.close();
  }
}
