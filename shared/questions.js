"use strict";
// The write gate and the browser read the same decision; neither invents an owner choice.
(function () {
  const labels = /^(?:\*\*)?(Question|Recommandation|Cons[ée]quence|D[ée]tails)(?:\*\*)?\s*:\s*(.*)$/i;
  const choices = /^\s*(?:[-*]\s*)?([A-H])\s*[:).\u2014-]\s*(\S.*)$/i;
  // A request addressed to the owner; a technical adjective such as "test valide"
  // is not a decision. Unsupported phrasing is refused rather than guessed.
  const ownerAction = /^(?:(?:valides|validez|acceptes|acceptez|approuves|approuvez|autorises|autorisez|choisis|choisissez|préfères|préférez|gardes|gardez|veux|voulez|souhaites|souhaitez)[- ](?:tu|vous)\b|(?:on|nous|tu|vous)\s+(?:valide|validons|accept|approuv|autoris|chois|préf|gard|publi|lanc|utilis)[a-zéèê-]*\b|quel(?:le)?s?\b.*\b(?:mettre|choisir|garder|retenir|utiliser)\b|(?:do you want|would you like|can we|shall we|should we|keep it|choose|approve|allow|accept|prefer)\b)/i;
  const openingVerbs = "Valides-tu, Acceptes-tu, Approuves-tu, Autorises-tu, Choisis-tu, Préfères-tu, Gardes-tu, "
    + "Veux-tu or Souhaites-tu (or the -vous form), On/Nous valide, accepte, choisit, garde, publie, lance or utilise, "
    + "or Quel(le)(s) ... mettre/choisir/garder/retenir/utiliser; for example \"Question : Valides-tu cet affichage ? OUI ou NON\"";
  const secondAction = /\b(?:et|puis|ainsi que|aussi|egalement|and|then|also)\b|[;/]|\bplus\s+(?:le|la|les|un|une|des|ce|cet|cette|ces)\b|,\s*(?:tu|vous|on|nous|you|we)\b/i;
  // How many answers the owner may pick, matched on accent-free text. PL (2026-11-29): an A-E
  // question that allowed several answers gave him no way to pick several.
  const singleMode = /\bune seule reponse\b/i;
  const multipleMode = /\bplusieurs reponses\b/i;
  const modeRequired = "say how many answers he may pick: write \"une seule réponse\" or \"plusieurs réponses possibles\" on its own line";

  function answerMode(lines, optionCount, requireMode) {
    const plain = lines.filter((line) => !choices.test(line)).join("\n").normalize("NFD").replace(/[̀-ͯ]/g, "");
    const single = singleMode.test(plain);
    const multiple = multipleMode.test(plain);
    if (single && multiple) return { error: "one answer mode only: " + modeRequired + ", not both" };
    if (single || multiple) return { mode: multiple ? "multiple" : "single", modeDeclared: true };
    if (optionCount >= 3 && requireMode) return { error: "three or more answers: " + modeRequired };
    // A stored question from before the mode existed lets him tick one or several.
    return { mode: optionCount >= 3 ? "multiple" : "single", modeDeclared: false };
  }

  // The posting contract: every write (MCP, store, poster tools) requires a declared mode.
  function parse(text, suppliedOptions = [], title = "") {
    return read(text, suppliedOptions, title, true);
  }

  function read(text, suppliedOptions, title, requireMode) {
    // post.py appends proof images after its provenance line. Keep those image
    // paragraphs for presentation without making them part of the decision fields.
    const [unsigned, ...footer] = String(text || "").replace(/^Posted by:[^\r\n]*(?:\r?\n|$)/i, "")
      .split(/\r?\nPosted by:[^\r\n]*(?:\r?\n|$)/i);
    const imageLines = [];
    const body = unsigned.replace(/^[\t ]*!\[[^\r\n]*\r?$/gm, (line) => { imageLines.push(line.trim()); return ""; }).trim();
    const attachments = [...imageLines, ...footer.join("\n").split(/\r?\n\s*\r?\n/)
      .filter((paragraph) => paragraph.includes("!["))].join("\n\n").trim();
    const sections = {};
    const introduction = [];
    let current = null;
    for (const line of body.split(/\r?\n/)) {
      const heading = line.match(labels);
      if (heading) {
        current = heading[1].toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
        if (sections[current] !== undefined) return { error: "one Question section is required" };
        sections[current] = heading[2];
      } else if (current) sections[current] += "\n" + line;
      else introduction.push(line);
    }
    const explicit = sections.question !== undefined;
    const source = explicit ? sections.question : [title, body].filter(Boolean).join("\n");
    // A dot between digits belongs to a version, not a sentence boundary.
    const candidates = source.split(/\n/).filter((line) => !choices.test(line)).join("\n").match(/(?:[^.!?\n]|\d\.(?=\d))*\?/g) || [];
    const unique = [...new Set(candidates.map((value) => value.trim()))];
    if (unique.length !== 1) return { error: "one precise owner decision is required; progress belongs in En cours" };
    const question = unique[0].replace(/^\[[^\]]+\]\s*/, "");
    const plainQuestion = question.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    // A refusal that hid the accepted openings left a builder guessing for 10 h (2026-10-21).
    if (!ownerAction.test(question)) {
      return { error: "ask one owner choice or approval: open the Question with " + openingVerbs
        + "; investigation and progress belong in En cours" };
    }
    if (secondAction.test(plainQuestion)) {
      return { error: "ask one owner choice or approval: one decision only, no et/puis/aussi, ';' or '/' joining a second one"
        + "; investigation and progress belong in En cours" };
    }
    let options = Array.isArray(suppliedOptions) ? suppliedOptions.map(String).filter((value) => value.trim()) : [];
    const answerSource = explicit ? sections.question : body.split(/^(?:\*\*)?D[ée]tails(?:\*\*)?\s*:/im)[0];
    if (!options.length) options = answerSource.split(/\r?\n/).map((line) => line.match(choices)).filter(Boolean).map((match) => `${match[1].toUpperCase()} : ${match[2]}`);
    if (!options.length && /\bOUI\b[\s\S]*\bNON\b|\bNON\b[\s\S]*\bOUI\b/i.test(answerSource)) options = ["OUI", "NON"];
    if (options.length < 2 || options.length > 8 || new Set(options).size !== options.length) return { error: "give two or more distinct possible answers" };
    const recommendedOptions = answerSource.split(/\r?\n/).filter((line) =>
      /^\s*(?:[-*]\s*)?(?:[A-H]|OUI|NON)\s*[:).\u2014-]\s*.*\(\s*recommande(?:e)?\s*\)/i
        .test(line.normalize("NFD").replace(/[\u0300-\u036f]/g, "")));
    const recommendation = (sections.recommandation || (body.match(/(?:Je recommande|Je conseille)[^\n]*/i) || [])[0]
      || (recommendedOptions.length === 1 ? recommendedOptions[0] : "")).trim();
    if (!recommendation) return { error: "give your recommendation" };
    const consequence = (sections.consequence || "").trim();
    if (explicit && !consequence) return { error: "give the consequence of this owner decision" };
    const decisionLines = body.split(/^(?:\*\*)?D[ée]tails(?:\*\*)?\s*:/im)[0].split(/\r?\n/);
    const mode = answerMode(decisionLines, options.length, requireMode);
    if (mode.error) return { error: mode.error };
    return { question, options, mode: mode.mode, modeDeclared: mode.modeDeclared, recommendation, consequence, legacy: !explicit,
      // Only an explicit Question heading separates context from decision text.
      explanation: explicit ? introduction.join("\n").trim() : "", attachments, details: (sections.details || "").trim() };
  }

  function latest(msg) {
    const thread = msg.thread || [];
    for (let i = thread.length - 1; i >= 0; i--) {
      if (thread[i].from === "human") return null;
      if (thread[i].from === "agent" && thread[i].kind === "question") return { ...read(thread[i].text, [], "", false), threadIndex: i };
    }
    return msg.direction === "agent" && msg.kind === "question"
      ? { ...read(msg.context, msg.options, msg.title, false), threadIndex: -1 } : null;
  }

  function requireDecision(text, options, title) {
    const result = parse(text, options, title);
    if (result.error) throw new Error(`OWNER DECISION REQUIRED: ${result.error}`);
    return result;
  }

  // The name a reply gives a chosen answer: its letter ("B : ..." -> "B"), else the answer itself (OUI).
  function choiceName(option) {
    const lettered = String(option).match(choices);
    return lettered ? lettered[1].toUpperCase() : String(option).trim();
  }

  // The stored reply: "Choix : B, C" first when he ticked any, then his own text, whole and
  // verbatim. PL (2026-11-29): whatever he writes in the box is read with his choices.
  function composeAnswer(chosenOptions, text) {
    const written = String(text || "");
    const names = (chosenOptions || []).map(choiceName).filter(Boolean);
    if (!names.length) return written;
    const head = `Choix : ${names.join(", ")}`;
    return written.trim() ? `${head}\n\n${written}` : head;
  }

  const api = { parse, latest, requireDecision, composeAnswer };
  if (typeof module !== "undefined") module.exports = api;
  else window.Questions = api;
})();
