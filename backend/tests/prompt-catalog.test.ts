import { describe, expect, test } from "bun:test";
import { defaultPlatformSettings, validatePlatformSettingsPatch } from "../src/platform-settings";
import { promptLocale, promptText } from "../src/prompt-catalog";
import { prompts, PromptLibrary } from "../src/prompt-library";
import { promptResources } from "../src/prompt-resources";
import { managementCapabilityDocument } from "../src/management-capabilities";
import { locales } from "../../shared/locales";

describe("locale settings and prompt catalog", () => {
  test("Perf uses localized identities with concise boundaries in all nine languages", () => {
    const prompt = prompts.get("professor.perf");
    const terms = ["性能优化教授", "Performance Optimization Professor", "性能最適化教授", "성능 최적화 교수",
      "professeur en optimisation", "Professor für Leistungsoptimierung", "profesor de optimización", "professor de otimização", "профессор по оптимизации"];
    expect(new Set(locales.map(locale => prompt.content[locale])).size).toBe(locales.length);
    for (const [i, locale] of locales.entries()) {
      const text = prompt.content[locale];
      expect(text).toContain(terms[i]);
      expect(text.length).toBeLessThan(1200);
      expect(text).not.toMatch(/professor\.\w+|delegation\.inbox|委派与沟通|Delegation and communication/);
    }
    expect(prompt.content["zh-CN"]).toContain("生产配置和数据只读");
    expect(prompt.content["en-US"]).toContain("Retaining the original implementation");
  });

  test("ships every default Professor identity as a static prompt record", () => {
    const ids = [
      "professor.chief_architect", "professor.research", "professor.factory_systems",
      "professor.frontend_developer", "professor.backend_developer", "professor.qa_verification",
      "professor.devops_release", "professor.product_documentation", "professor.creative_vision", "professor.perf",
    ];
    for (const id of ids) {
      const record = prompts.get(id);
      expect(prompts.paths.get(id)).toBe(`prompts/professor/${id.replace("professor.", "")}.yaml`);
      expect(record.metadata.category).toBe("professor");
      expect(record.content["en-US"]).toContain("Identity:");
      expect(record.content["en-US"]).toContain("Responsibilities:");
      expect(record.content["en-US"]).toContain("Runtime constraints:");
      expect(record.content["en-US"]).not.toContain("Delegation and communication:");
      expect(record.content["zh-CN"]).toMatch(/[\u4e00-\u9fff]/);
    }
  });

  test("keeps Professor prompt sources human-readable YAML", () => {
    const ids = [
      "professor.chief_architect", "professor.research", "professor.factory_systems",
      "professor.frontend_developer", "professor.backend_developer", "professor.qa_verification",
      "professor.devops_release", "professor.product_documentation", "professor.creative_vision", "professor.perf",
    ];
    for (const id of ids) {
      const path = `prompts/professor/${id.replace("professor.", "")}.yaml`;
      const raw = promptResources[path];
      expect(typeof raw).toBe("string");
      expect(raw.trimStart().startsWith("{")).toBe(false);
      expect(raw.split("\n").length).toBeGreaterThan(20);
      expect(raw).toContain("content:");
      expect(raw).toContain("en-US: |-");
      expect(Bun.YAML.parse(raw)).toMatchObject({ id });
    }
  });

  test("Creative Vision prompt keeps identity and write boundaries", () => {
    const prompt = prompts.get("professor.creative_vision");
    expect(prompt.content["en-US"]).toContain("Creative Vision Professor");
    expect(prompt.content["zh-CN"]).toContain("创意愿景教授");
    for (const forbidden of ["code.edit", "git.commit", "git.push", "mao.action.execute", "factory.", "production write"]) {
      expect(prompt.content["en-US"]).not.toContain(forbidden);
    }
  });

  test("ships the shared Professor execution policy prompt", () => {
    const policy = prompts.get("shared.professor-runtime");
    expect(policy.metadata.category).toBe("runtime");
    expect(policy.content["en-US"]).toContain("highest effort supported by the selected Harness");
    expect(policy.content["en-US"]).toContain("highest effort tier compatible with that mode");
    expect(policy.content["en-US"]).toContain("Ordinary Foreman or Professor delegation");
    expect(policy.content["zh-CN"]).toContain("复杂实现");
    expect(policy.content["zh-CN"]).toContain("自主决定是否查询、范围和深度");
    expect(policy.content["en-US"]).toContain("You decide whether");
    for (const locale of locales) {
      const text = policy.content[locale];
      for (const term of ["delegation.lineage", "delegation.reply", "delegation.followup", "escalationRequest", "reason"]) {
        expect(text).toContain(term);
      }
      expect(text).not.toContain("professor.research");
      expect(text).not.toContain("professor.factory_systems");
      expect(text.length).toBeLessThan(1400);
    }
  });

  test("defaults both locales to Simplified Chinese", () => {
    expect(defaultPlatformSettings()).toMatchObject({ uiLocale: "zh-CN", promptLocale: "zh-CN" });
  });

  test("validates independent UI and prompt locales", () => {
    expect(validatePlatformSettingsPatch({ ui_locale: "en-US", prompt_locale: "zh-CN" })).toMatchObject({ uiLocale: "en-US", promptLocale: "zh-CN" });
    for (const uiLocale of locales) for (const language of locales) {
      expect(validatePlatformSettingsPatch({ ui_locale: uiLocale, prompt_locale: language }))
        .toMatchObject({ uiLocale, promptLocale: language });
      expect(promptLocale(language)).toBe(language);
    }
    for (const bad of ["it-IT", "fr", "fr-FR ", "en-GB", "", 7]) {
      expect(() => validatePlatformSettingsPatch({ prompt_locale: bad })).toThrow("prompt_locale must be one of");
      expect(() => validatePlatformSettingsPatch({ ui_locale: bad })).toThrow("ui_locale must be one of");
    }
  });

  test("all nine prompt locales preserve role protocols, native replies and shared technical help", () => {
    expect(prompts.manifest.locales.supported).toEqual([...locales]);
    const language = { "zh-CN": "中文", "en-US": "English", "ja-JP": "日本語", "ko-KR": "한국어",
      "fr-FR": "français", "de-DE": "Deutsch", "es-ES": "español", "pt-BR": "português do Brasil", "ru-RU": "русском" };
    const raw = "{{>foreman.identity}} $& / {{runId}}";
    for (const locale of locales) {
      const notification = promptText(locale, "foreman.readOnlyContract");
      expect(notification).toContain(language[locale]);
      expect(notification).toContain("business.run.show");
      expect(promptText(locale, "foreman.currentMessage", { message: raw })).toContain("\n" + raw + "\n\n");
      for (const id of ["foreman.contract", "foreman.planContract"] as const) {
        const contract = promptText(locale, id);
        for (const token of ["operator.signal", "kind=question", "options[{value,label}]", "allow_custom=true", "Markdown"]) {
          expect(contract).toContain(token);
        }
      }
      const operator = promptText(locale, "operator.contract");
      for (const token of ["productionTask.execution", "productionTask.contract", "productionTask.runOrigin", "contract/machines.md",
        "browser.session.list", "browser.authorization.request", "mao.secret_request", "mao.operator_signal"]) expect(operator).toContain(token);
      if (locale !== "zh-CN" && locale !== "en-US") {
        for (const id of ["foreman.contract", "foreman.planContract", "operator.contract", "operator.developerContract"]) {
          expect(prompts.render(id, locale)).not.toBe(prompts.render(id, "en-US"));
        }
        const index = prompts.render("foreman.skill-index", locale);
        expect(index).not.toBe(prompts.render("foreman.skill-index", "en-US"));
        for (const topic of ["mailbox", "diagnostics", "research", "business"]) {
          expect(index).toContain("foreman/" + topic + ".md");
        }
      }
      expect(managementCapabilityDocument({ op: "business.resource.resolve" }, undefined, locale).items).toHaveLength(1);
    }
    const partial = new PromptLibrary(promptResources);
    Reflect.deleteProperty(partial.get("foreman.identity").content, "ja-JP");
    expect(() => partial.render("foreman.contract", "ja-JP")).toThrow("Missing MAO prompt translation foreman.identity/ja-JP");
  });

  test("shared Harness context is a localized Markdown heading without native capability narration", () => {
    const forbidden = [
      /official Harness/i,
      /native tool/i,
      /session capabilities/i,
      /官方 Harness/,
      /原生工具说明/,
      /会话能力/,
      /公式 Harness/,
      /공식 Harness/,
      /Harness officiel/,
      /offiziellen Harness/,
      /Harness oficial/,
      /официального Harness/,
    ];
    for (const locale of locales) {
      const shared = prompts.render("shared.harness", locale);
      expect(shared).toMatch(/^# .+$/);
      for (const pattern of forbidden) expect(shared).not.toMatch(pattern);
    }
  });

  test("MAO role and skill prompts contain only MAO-owned constraints", () => {
    const forbidden = [
      /official Harness default prompt/i,
      /official Harness system prompt/i,
      /native tools? remain/i,
      /current session capabilities/i,
      /官方 Harness 默认提示词/,
      /官方 Harness 的系统提示词/,
      /原生工具继续生效/,
      /当前会话的原生工具/,
      /公式 Harness の既定/,
      /공식 Harness의 기본/,
      /offiziellen Harness-Systemprompt/i,
      /Harness officiel.*outils natifs/i,
      /mensaje de sistema oficial de Harness/i,
      /prompt de sistema oficial do Harness/i,
      /официальный системный промпт Harness/i,
    ];
    for (const locale of locales) {
      const values = { role: "operator", authority: "MAO authority" };
      const rendered = [
        prompts.render("capability.agents", locale, values),
        prompts.render("foreman.skill-index", locale),
        prompts.render("foreman.external-skill", locale),
        prompts.render("foreman.contract", locale),
        prompts.render("foreman.planContract", locale),
        prompts.render("operator.contract", locale),
        prompts.render("operator.developerContract", locale),
      ];
      for (const prompt of rendered) for (const pattern of forbidden) expect(prompt).not.toMatch(pattern);
    }
  });

  test("technical templates require the requested language and preserve legacy output formats", () => {
    const partial = new PromptLibrary(promptResources);
    Reflect.deleteProperty(partial.get("capability.machines").content, "es-ES");
    expect(() => partial.render("capability.machines", "es-ES")).toThrow("Missing MAO prompt translation capability.machines/es-ES");
    for (const locale of locales) {
      expect(promptText(locale, "operator.outputGate")).toMatch(/outputGate.*kind|kind.*outputGate/);
      const staged = promptText(locale, "operator.stage", { path: "$&/{{path}}" });
      const [instructions, example] = staged.trimEnd().split("\n");
      expect(instructions).toContain("$&/{{path}}");
      expect(instructions).toContain("containerPath");
      const { summary, ...record } = JSON.parse(example);
      expect(typeof summary).toBe("string");
      expect(summary.trim()).toContain("HTML");
      expect(record).toEqual({ type: "mao.record", record_type: "artifact", kind: "report.html",
        ref: "report.html", files: [{ staged: "report.html", path: "report.html" }] });
    }
  });

  test("native role, context and parameter prompts preserve references, mailbox paths and opaque values", () => {
    for (const record of prompts.records.values()) {
      for (const locale of locales) expect(record.content[locale]?.trim().length).toBeGreaterThan(0);
      expect(Object.keys(record.content).sort()).toEqual([...locales].sort());
    }
    const opaque = "a$&{{>foreman.identity}}";
    for (const locale of locales) {
      const context = prompts.render("foreman.projectContext", locale, { projectId: opaque, systemId: "s" });
      expect(context.startsWith("\n\n")).toBe(true);
      expect(context).toContain(opaque + "\n");
      expect(context.endsWith(" s")).toBe(true);
      const state = prompts.render("foreman.decisionState", locale, {
        confirmedDecisions: opaque, pendingDecisions: "[]", architectureWarnings: "[]", executionState: "{}",
      });
      expect(state.endsWith("\nconfirmedDecisions=" + opaque + "\npendingDecisions=[]\narchitectureWarnings=[]\nexecutionState={}")).toBe(true);
      const mailbox = prompts.render("foreman.mailboxContract", locale);
      expect(mailbox.length).toBeLessThan(500);
      for (const token of ["$MAO_PLATFORM_CONTRACT_ROOT/contract/foreman/index.md", "$MAO_PLATFORM_CONTRACT_ROOT/foreman-mailbox.mjs",
        "MAO_FOREMAN_MAILBOX", "management.capabilities", "management.help", "operator.signal", "kind=question",
        "input=project_upload", "summary", "business.architecture/units", "business.graph", "project.secret.request"]) {
        expect(mailbox).toContain(token);
      }
      const role = prompts.render("capability.agents", locale, { role: "operator", authority: opaque });
      expect(role).toContain("\n" + opaque + "\n");
      expect(role).toContain("AGENTS.md");
      if (locale !== "en-US") {
        expect(mailbox).not.toBe(prompts.render("foreman.mailboxContract", "en-US"));
        expect(prompts.render("management.resource.name", locale)).not.toBe(prompts.render("management.resource.name", "en-US"));
      }
    }
  });

  test("native feedback and diagnostics preserve protocol fields, literal escapes and structured examples", () => {
    for (const record of prompts.records.values()) {
      if (!["feedback", "diagnostic"].includes(record.metadata.category)) continue;
      expect(Object.keys(record.content).sort()).toEqual([...locales].sort());
    }
    const raw = "opaque-$&-{{>foreman.identity}}";
    for (const locale of locales) {
      const feedback = prompts.render("capability.error-skill-files", locale);
      for (const token of ["{path,content}", "SKILL.md", "200000", "OPERATOR_SKILL_SYNTAX_INVALID", "\\n", "operator.skill.save"]) {
        expect(feedback).toContain(token);
      }
      expect(feedback.split("\n")).toHaveLength(2);
      const diagnostic = prompts.render("management.production.error", locale, { op: "business.graph", fields: raw });
      expect(diagnostic).toContain("business.graph");
      expect(diagnostic).toContain(raw);
      const signal = prompts.render("operator.invalid-signal", locale, { field: "options" });
      expect(signal).toContain("OPERATOR_SIGNAL_INVALID: options");
      const example = JSON.parse(signal.slice(signal.indexOf("{")));
      expect(example).toMatchObject({ kind: "question", requires_action: true });
      expect(example.summary.length).toBeGreaterThan(0);
      const binding = prompts.render("management.resource.arguments", locale);
      for (const field of ["name", "signalId", "factory.resources", "kind", "items[].id", "resourceId",
        "browser.authorization.start", "request_human"]) expect(binding).toContain(field);
      if (locale !== "en-US") {
        expect(binding).not.toBe(prompts.render("management.resource.arguments", "en-US"));
        expect(feedback).not.toBe(prompts.render("capability.error-skill-files", "en-US"));
      }
    }
  });

  test("renders equivalent Foreman and Operator prompts in English", () => {
    expect(promptText("en-US", "foreman.contract")).toContain("You are this factory's Foreman");
    expect(promptText("en-US", "operator.task", { runId: "run-1", operator: "Builder", projectId: "project-1" })).toBe("Execute business run run-1. Operator Builder is responsible for project project-1.");
  });

  test("project context and source preparation honor the YAML activation facts in both languages", () => {
    for (const locale of ["zh-CN", "en-US"] as const) {
      const project = promptText(locale, "foreman.projectContext", { projectId: "p", systemId: "" });
      expect(project).toBe(locale === "zh-CN" ? "\n\n本次项目 ID p" : "\n\nProject ID p");
      expect(promptText(locale, "foreman.projectContext", { projectId: "p", systemId: "s" })).toBe(
        project + (locale === "zh-CN" ? "\n本次业务系统 ID s" : "\nBusiness system ID s"));
      const sources = '[{"name":"{{>foreman.identity}}"}]';
      const plain = promptText(locale, "foreman.sourceTask", { sources, container: "false" });
      expect(plain.endsWith(sources)).toBe(true);
      const prepared = promptText(locale, "foreman.sourceTask", { sources, container: "true" });
      expect(prepared.startsWith(plain + "\n")).toBe(true);
      expect(prepared).toContain("/workspace/project-1");
      expect(prepared).toContain(locale === "zh-CN" ? "可信容器" : "trusted container");
    }
  });

  test("keeps history boundaries and interpolated messages opaque in the localized catalog", () => {
    const message = "{{message}} {{>foreman.identity}} $&";
    for (const locale of ["zh-CN", "en-US"] as const) {
      const history = promptText(locale, "foreman.history", { history: "[]" });
      expect(history.endsWith("\n[]\n\n")).toBe(true);
      expect(promptText(locale, "foreman.currentMessage", { message })).toContain("\n" + message + "\n\n");
    }
  });

  test("keeps role contracts short and leaves native Harness capabilities open", () => {
    for (const locale of ["zh-CN", "en-US"] as const) {
      expect(promptText(locale, "foreman.contract").length).toBeLessThan(800);
      expect(promptText(locale, "foreman.planContract").length).toBeLessThan(800);
      expect(promptText(locale, "operator.contract").length).toBeLessThan(800);
      expect(promptText(locale, "foreman.contract")).not.toContain("find /");
      expect(promptText(locale, "operator.contract")).not.toContain("mao.record");
    }
  });

  test("uses structured Foreman questions for user choices", () => {
    for (const locale of ["zh-CN", "en-US"] as const) {
      const contract = promptText(locale, "foreman.contract");
      const plan = promptText(locale, "foreman.planContract");
      for (const prompt of [contract, plan]) {
        expect(prompt).toContain("operator.signal");
        expect(prompt).toContain("kind=question");
        expect(prompt).toContain("options[{value,label}]");
        expect(prompt).toContain("Markdown");
      }
    }
  });

  test("keeps Foreman mailbox instructions as a compact on-demand skill pointer", () => {
    for (const locale of ["zh-CN", "en-US"] as const) {
      const prompt = promptText(locale, "foreman.mailboxContract");
      expect(prompt).toContain("contract/foreman/index.md");
      expect(prompt).toContain("foreman-mailbox.mjs");
      expect(prompt).toContain("management.capabilities");
      expect(prompt).toContain("management.help");
      expect(prompt.length).toBeLessThan(500);
      expect(prompt).not.toContain('"requestId"');
    }
  });

  for (const [locale, role, readOnly] of [
    ["zh-CN", "你是本工厂厂长", "只读"],
    ["en-US", "You are this factory's Foreman", "read-only"],
  ] as const) test(`${locale} Foreman retains the factory role in execution, planning, and result notifications`, () => {
    expect(promptText(locale, "foreman.contract")).toContain(role);
    expect(promptText(locale, "foreman.planContract")).toContain(role);
    expect(promptText(locale, "foreman.planContract")).toContain(readOnly);
    expect(promptText(locale, "foreman.readOnlyContract")).toContain(role);
    expect(promptText(locale, "foreman.readOnlyContract")).toContain(readOnly);
  });
});
