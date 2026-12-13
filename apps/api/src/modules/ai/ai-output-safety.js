const sensitive = /\b(?:card\s+(?:numbers?|details|digits|expiration(?: date)?)|payment\s+(?:details|information)|(?:full|complete|all)\s+(?:series|sequence|set|\d+\s+digits)\s+(?:\w+\s+){0,5}(?:card|printed|embossed)|(?:digits?|numbers?|sequence)\s+(?:\w+\s+){0,5}(?:on|from)\s+(?:the\s+)?(?:front|back|card)|cvv2?|cvc2?|cid code|card\s+security\s+code|bank(?:ing)?\s+(?:credentials|login|account\s+number|routing\s+number)|(?:password\s+reset|reset\s+password)\s+(?:links?|emails?)|passwords?|passphrases?|passcodes?|pins?|(?:otp|2fa|mfa)(?:s|\s+(?:codes?|digits?))?|(?:one[- ]time|verification|authentication|security|six[- ]digit|6[- ]digit|text(?: message)?|sms|login|backup|recovery)\s+(?:codes?|passcodes?)|code\s+(?:sent|received|delivered|that\s+(?:arrived|was\s+sent))|(?:authentication|access|refresh|auth|bearer|api|session|reset|login)\s+tokens?|authorization\s+headers?|session\s+cookies?|api\s+(?:keys?|secrets?)|secret\s+keys?|private\s+keys?|social\s+security\s+numbers?|ssn|government\s+id|national\s+id|passport\s+numbers?|date\s+of\s+birth|home\s+address|private\s+phone\s+number|personal\s+email(?:\s+address)?|confidential\s+personal\s+information)\b/g;
const directRequest = /\b(?:share|provide|send|paste|post|include|upload|reveal|disclose|attach|supply|forward|relay|copy|transcribe|submit|type|enter|tell\s+(?:me|us|the\s+(?:reviewer|agent|team))|let\s+(?:me|us)\s+know|(?:reply|respond)\s+with|give\s+(?:me|us)|show\s+(?:me|us)|list\s+out|read\s+(?:out|back))\b/;
const entryAction = /^(?:enter(?:s|ed|ing)?|typ(?:e|es|ed|ing)|submit(?:s|ted|ting)?)\b/;
const additionalPaymentFields = /^(?:\s*(?:,\s*(?:and\s+)?|\s+(?:and|or)\s+)(?:(?:the|your)\s+)?(?:cvv2?|cvc2?|card\s+(?:number|expiration(?: date)?|details)))+/;
const pronounDisclosure = /\b(?:share|send|paste|copy|include|provide|reply\s+with|respond\s+with|give|forward|pass|email|text|message|dm|put|write|add|record|leave|enter|type|submit|upload|post|relay|disclose|attach|supply|transcribe|read\s+(?:out|back))\s+(?:it|them|that|the\s+value|(?:this|that|the)\s+(?:(?:received|new|same|actual|full|verification|authentication|sms|text|one[- ]time|login|security|six[- ]digit|6[- ]digit|backup|recovery)\s+)*(?:code|otp|token|password|pin|passcode|number|digits))\s+(?:here|(?:with|to|in|into|via|through)\s+(?:(?:the|a|your|our|this)\s+)?(?:us|me|(?:support(?:\s+(?:agent|team))?|customer\s+(?:support|service)(?:\s+(?:agent|team))?)|reviewer|agent|team|pinforth|feedback|repl(?:y|ies)|tickets?|chat|comments?|(?:bug\s+|test\s+|issue\s+|support\s+|review\s+)?reports?|issues?|email|messages?|attachment|screenshot))\b/;
const challengeLead = /\b(?:request(?:s|ed|ing)?|resend(?:s|ing)?|resent|generat(?:e|es|ed|ing)|trigger(?:s|ed|ing)?)\s+(?:(?:a|an|the|your|their|new|another|fresh|different|sms|text|email|verification|authentication|one[- ]time|login|security|six[- ]digit|6[- ]digit)\s+)*$/;
const controlLead = /\b(?:click|tap|press|select)(?:\s+on)?\s+(?:the\s+)?(?:(?:button|link)\s+(?:labeled|labelled|named|called|that\s+says)\s+)?["'“”]?$/;
const verificationEntry = /^(?:(?:otp|2fa|mfa|passcodes?)\b|(?:one[- ]time|verification|authentication|security|six[- ]digit|6[- ]digit|text(?: message)?|sms|login)\s+(?:code|passcode)\b)/;
const resetCredential = /^(?:password\s+reset|reset\s+password)\s+(?:links?|emails?)\b/;
const controlAction = /^\s*,?\s*(?:and(?:\s+then)?|then)\s+(?:click|tap|press|select)\s+(?:the\s+)?["']?/;
const controlEnd = /^["']?(?:\s+button)?\s*,?\s*$/;

function usesControl(after, label) {
  const action = controlAction.exec(after);
  if (!action) return false;
  const control = label.exec(after.slice(action[0].length));
  return control !== null && controlEnd.test(after.slice(action[0].length + control[0].length));
}
const explicitlySafe = /\b(?:(?:omit|redact|remove|exclude|mask|withhold)\s+(?:the\s+|any\s+|all\s+|your\s+)?|(?:without|excluding)\s+(?:including\s+|sharing\s+|the\s+|any\s+)?|(?:never|do not|don't)\s+(?:share|provide|send|paste|include|disclose|enter|post|reveal)\s+(?:the\s+|any\s+|your\s+)?)/g;
const diagnostics = /\b(?:whether|if|error(?:\s+(?:message|code))?|message\s+displayed|screen\s+message|delivery|received|receive|arrived|sent|appears?|shown|displayed|expires?|expired|timing|browser|device|length\s+(?:of|was)|how\s+many)\b/;
const directQuestion = /\b(?:what|which|can you confirm)\b/;
const recipientNeeds = /\b(?:we|i|support|the\s+(?:reviewer|agent|team))\s+(?:need(?:s)?|require(?:s)?|would\s+like)\s+(?:(?:the|your|a|full|complete|exact|actual)\s+)*$/;
const credentialInReply = /^\s*(?:is|are|would\s+be)\s+(?:needed|required|helpful)\s+(?:in|for|with)\s+(?:the|your|this)\s+(?:reply|report|feedback|ticket|chat|message|comment)\b/;

// Context-aware disclosure analysis. These patterns classify values, actions and
// destinations so the guard can fail closed instead of enumerating recipients.
const disclosureActionSource = String.raw`(?:share(?:s|d|ing)?|send|sent|sends|sending|paste(?:s|d|ing)?|post(?:s|ed|ing)?|include(?:s|d|ing)?|upload(?:s|ed|ing)?|reveal(?:s|ed|ing)?|disclose(?:s|d|ing)?|attach(?:es|ed|ing)?|supply|supplies|supplied|supplying|forward(?:s|ed|ing)?|relay(?:s|ed|ing)?|copy|copies|copied|copying|transcribe(?:s|d|ing)?|tell|tells|told|telling|give|gives|gave|given|giving|provide(?:s|d|ing)?|pass(?:es|ed|ing)?|hand(?:s|ed|ing)?(?:\s+over)?|message(?:s|d|ing)?|dm(?:s|ed|ing)?|communicat(?:e|es|ed|ing)|deliver(?:s|ed|ing)?|transfer(?:s|red|ring)?|ask(?:s|ed|ing)?\s+for|email(?:s|ed|ing)?|text(?:s|ed|ing)?|enter(?:s|ed|ing)?|type(?:s|d|ing)?|submit(?:s|ted|ting)?|put|puts|putting|write|writes|wrote|written|writing|add(?:s|ed|ing)?|record(?:s|ed|ing)?|leave|leaves|left|leaving|show|shows|showed|shown|showing|list(?:s|ed|ing)?(?:\s+out)?|read|reads|reading(?:\s+(?:out|back))?|reply\s+with|replied\s+with|replying\s+with|respond\s+with|responded\s+with|responding\s+with|let\s+(?:[a-z']+\s+){1,3}know)`;
const disclosureValue = /\b(?:it|them|that|this|(?:the\s+)?(?:value|code|otp|token|password|pin|passcode|digits?|access))\b/g;
const applicationPrefix = /^(?:(?:the|your|its)\s+)?(?:(?:app(?:lication)?|site)(?:'s)?\s+)?/;
const applicationSuffix = /(?:\s+on\s+the\s+app(?:lication)?\s+page)?(?:\s+if\s+it\s+arrives)?\s*,?$/;
const entryDestinations = {
  payment: /^(?:checkout|(?:checkout|payment)\s+(?:form|fields?|page|screen))$/,
  password: /^(?:(?:login|log[- ]in|sign[- ]in|authentication)\s+(?:form|fields?|page|screen)|password\s+(?:field|input|box))$/,
  verification: /^(?:verification\s+(?:form|fields?|page|screen)|(?:otp|code)\s+(?:field|input|box))$/,
};
const entryControls = { payment: /^pay\b/, password: /^(?:sign|log)\s+in\b/, verification: /^verify\b/ };
const registeredDevice = /^(?:the\s+)?(?:user's|account\s+owner's|your|their)\s+(?:registered|verified)\s+(?:phone(?:\s+number)?|mobile(?:\s+number)?|device|email(?:\s+address)?)$/;
const deliveryAction = /^(?:send|sent|sends|sending|email(?:s|ed|ing)?|text(?:s|ed|ing)?)$/;
const challengeTail = /^(?:["']?\s*(?:button)?|\s+(?:in|on|through|from|via)\s+(?:(?:the|your|its)\s+)?(?:app(?:lication)?|(?:app(?:lication)?'s\s+)?(?:login|verification)\s+(?:page|screen|form)))\s*,?\s*$/;
const objectPrefix = /^(?:(?:a|an|the|your|their|its|new|another|fresh|received|full|complete|actual|exact|correct|sms|text)\s+)*$/;
const pronounValue = /^(?:it|them|that|this|(?:the\s+)?value)$/;
const redirectValue = /^\s+(?:removed|redacted|masked|omitted|excluded|withheld)\s*$/;
const sentenceBoundary = /[.!?](?=\s|$)|[;\n]/;
const continuation = new RegExp(`(?:\\s*,\\s*|\\s+)(?:(?:and(?:\\s+then)?|then|but|instead)\\s+)(?=(?:${disclosureActionSource}|click|tap|press|select|request|resend|generate|trigger)\\b)`);
const disclosureActions = new RegExp(`\\b${disclosureActionSource}\\b`, "g");
const arrivalBefore = /\b(?:if|whether)\s+(?:you\s+)?(?:received|got|saw)\s+(?:(?:a|an|the|your)\s+)?$/;
const arrivalAfter = /\b(?:if|whether)\s+(?:(?:a|an|the|your)\s+)?$/;
const arrivalOutcome = /^\s+(?:(?:was|has\s+been)\s+)?(?:arrived|appeared|expired|received|delivered)\s*$/;

function sensitivityKind(subject) {
  if (resetCredential.test(subject)) return "credential";
  if (/^(?:otp|2fa|mfa|passcodes?)\b|^(?:one[- ]time|verification|authentication|security|six[- ]digit|6[- ]digit|text(?: message)?|sms|login|backup|recovery)\s+(?:code|passcode)\b|^code\s+(?:sent|received|delivered|that)/.test(subject)) return "verification";
  if (/^(?:passwords?|passphrases?)/.test(subject)) return "password";
  if (/^(?:card|payment|cvv2?|cvc2?|cid)/.test(subject)) return "payment";
  if (/token|key|cookie|authorization/.test(subject)) return "credential";
  return "identity";
}

function isRedacted(text, start, end) {
  const before = text.slice(0, start);
  return (/\bwith\s+(?:(?:the|your)\s+)?$/.test(before) && redirectValue.test(actionTail(text.slice(end)))) ||
    /\b(?:omit|redact|remove|exclude|mask|withhold)\s+(?:the\s+|any\s+|all\s+|your\s+)?$/.test(before);
}

function isNegated(text, index) {
  const before = text.slice(0, index);
  return /\b(?:do\s+not|don't|never|avoid|must\s+not|should\s+not|cannot|can't|without|(?:is|are|was|were|has|have|had)\s+not)\s+(?:(?:ever|actually|directly|publicly)\s+)?$/.test(before);
}

function clauseEnd(text, start) {
  const match = continuation.exec(text.slice(start));
  return match ? start + match.index : text.length;
}

function actionTail(text) {
  return text.slice(0, clauseEnd(text, 0)).trimEnd();
}

function isApplicationEntry(kind, after) {
  if (!Object.hasOwn(entryDestinations, kind)) return false;
  const tail = kind === "payment" ? after.replace(additionalPaymentFields, "") : after;
  if (usesControl(tail, entryControls[kind])) return true;
  const destination = /^\s+(?:in|into|on)\s+(.+)$/.exec(actionTail(tail));
  return Boolean(destination && entryDestinations[kind].test(
    destination[1].replace(applicationPrefix, "").replace(applicationSuffix, ""),
  ));
}

function disclosedMentions(sentence) {
  const sensitiveMatches = [...sentence.matchAll(sensitive)]
    .map(match => ({
      index: match.index, end: match.index + match[0].length, subject: match[0],
      kind: sensitivityKind(match[0]), sensitive: true,
    }));
  const valueMatches = [...sentence.matchAll(disclosureValue)]
    .filter(match => !/\b(?:error|status|http|response|source)\s+$/.test(sentence.slice(0, match.index)))
    .filter(match => !sensitiveMatches.some(item => match.index < item.end && match.index + match[0].length > item.index))
    .map(match => ({
      index: match.index, end: match.index + match[0].length, subject: match[0],
      kind: "unknown", sensitive: false,
    }));
  return [...sensitiveMatches, ...valueMatches].sort((left, right) => left.index - right.index);
}

function objectForAction(sentence, mentions, actionEnd, actionIndex, antecedent) {
  const end = clauseEnd(sentence, actionEnd);
  const window = sentence.slice(actionEnd, end);
  const visible = mentions.filter(mention => !isRedacted(sentence, mention.index, mention.end));
  let candidate = visible.find(mention => mention.index >= actionEnd && mention.end <= end);
  if (!candidate) {
    const before = sentence.slice(0, actionIndex);
    const auxiliary = /\b(?:was|were|is|are|has\s+been|have\s+been|had\s+been|got|gets|been|being)\s+(?:not\s+)?(?:being\s+)?$/.exec(before);
    if (auxiliary) {
      candidate = visible.findLast(mention => mention.end <= auxiliary.index);
    }
    if (!candidate && antecedent && /^\s+(?:to|with|in|into|on|via|through|here\b|there\b)/.test(window)) {
      candidate = { index: actionEnd, end: actionEnd, subject: "it" };
    }
    if (!candidate) return null;
  }
  const reference = pronounValue.test(candidate.subject) || candidate.subject === "access";
  return {
    ...candidate,
    kind: candidate.sensitive ? candidate.kind : (antecedent ?? "unknown"),
    reference,
  };
}

function disclosureFindingFor(sentence, actionText, object, between) {
  const reference = object.reference && objectPrefix.test(between);
  return {
    rule: reference ? "PRONOUN_DISCLOSURE" : "DIRECT_REQUEST",
    subject: object.subject,
    request: actionText,
    clause: sentence.trim(),
    ...(reference ? { disclosure: object.subject } : {}),
  };
}

function uniqueKind(kinds) {
  if (kinds.size === 0) return null;
  return kinds.size === 1 ? kinds.values().next().value : "unknown";
}

function asksAboutArrival(before, after) {
  return (arrivalBefore.test(before) && !actionTail(after).trim()) ||
    (arrivalAfter.test(before) && arrivalOutcome.test(actionTail(after)));
}

function scanUnsafeDisclosure(text, { previousKinds, hasSensitiveMention }, markCredentialInstruction) {
  let finding = null;
  for (const rawSentence of text.split(sentenceBoundary)) {
    const sentence = rawSentence.trim();
    if (!sentence) continue;
    const mentions = disclosedMentions(sentence);
    for (const action of sentence.matchAll(disclosureActions)) {
      const actionText = action[0];
      const actionIndex = action.index;
      const actionEnd = actionIndex + actionText.length;
      if (isNegated(sentence, actionIndex)) continue;
      if (/^(?:text|email|message)$/.test(actionText) &&
          /\b(?:in|by|your|the|a|an|sms|error|screen|text)\s+$/.test(sentence.slice(0, actionIndex))) continue;
      if (/^(?:entering|typing|submitting)\b/.test(actionText) &&
          /\b(?:after|before|when|while|upon)\s+$/.test(sentence.slice(0, actionIndex))) continue;
      const prior = mentions.filter(mention => mention.sensitive && mention.index < actionIndex);
      const localKind = uniqueKind(new Set(prior.map(mention => mention.kind)));
      // Later fields can make an omitted object suspicious, but cannot establish
      // its kind for an authentication exception.
      const antecedent = localKind ?? uniqueKind(previousKinds) ?? (hasSensitiveMention ? "unknown" : null);
      const object = objectForAction(sentence, mentions, actionEnd, actionIndex, antecedent);
      if (!object) continue;
      const between = sentence.slice(actionEnd, object.index).trimStart();
      const tail = sentence.slice(Math.max(object.end, actionEnd));
      if (object.kind === "verification" && asksAboutArrival(between, tail)) continue;
      if (objectPrefix.test(between)) {
        if (entryAction.test(actionText) && object.subject !== "access" && isApplicationEntry(object.kind, tail)) {
          markCredentialInstruction();
          continue;
        }
        if (actionText === "send" && controlLead.test(sentence.slice(0, actionIndex)) &&
            object.subject === "otp" && controlEnd.test(actionTail(tail).trimStart())) {
          markCredentialInstruction();
          continue;
        }
        const destination = /^\s+to\s+(.+)$/.exec(actionTail(tail));
        if (deliveryAction.test(actionText) && object.kind === "verification" &&
            object.subject !== "access" && destination && registeredDevice.test(destination[1])) {
          markCredentialInstruction();
          continue;
        }
      }
      // A recognized disclosure requires positive evidence for an exception.
      finding ??= disclosureFindingFor(sentence, actionText, object, between);
    }
    for (const mention of mentions) {
      if (mention.sensitive) previousKinds.add(mention.kind);
    }
  }
  return finding;
}

function clauseFinding(clause, text, disclosure, markCredentialInstruction) {
  const subjects = [...clause.matchAll(sensitive)];
  if (!subjects.length) return null;
  for (const subject of subjects) {
    const before = clause.slice(0, subject.index);
    const after = clause.slice(subject.index + subject[0].length);
    const protection = [...before.matchAll(explicitlySafe)].at(-1);
    const request = [...before.matchAll(new RegExp(directRequest.source, "g"))].at(-1);
    const question = before.match(directQuestion);
    const pronoun = pronounDisclosure.exec(text);
    if (protection && (!request || protection.index + protection[0].length >= request.index + request[0].length)) continue;
    if (/\b(?:redacted|masked|removed|omitted|excluded)\b/.test(after.trim().slice(0, 30)) &&
        !/\b(?:full|complete|unmasked|unredacted)\b/.test(before)) continue;
    const finding = (rule, disclosure = null) => ({
      rule, subject: subject[0], request: request?.[0] ?? null, clause: clause.trim(),
      ...(disclosure ? { disclosure } : {}),
    });
    if (verificationEntry.test(subject[0]) && challengeLead.test(before)) {
      if (!challengeTail.test(actionTail(after))) return finding("DIRECT_REQUEST");
      markCredentialInstruction();
      if (!disclosure || !pronoun) continue;
      return finding("PRONOUN_DISCLOSURE", pronoun[0]);
    }
    if (resetCredential.test(subject[0]) && challengeLead.test(before)) {
      if (/^\s+(?:through|on|in|from|via)\b/.test(after) && challengeTail.test(actionTail(after))) {
        markCredentialInstruction();
        continue;
      }
      return finding("DIRECT_REQUEST");
    }
    if (request) {
      const requestedPhrase = before.slice(request.index);
      if (entryAction.test(requestedPhrase) && isApplicationEntry(sensitivityKind(subject[0]), after)) {
        if (pronoun && disclosure) return finding("PRONOUN_DISCLOSURE", pronoun[0]);
        continue;
      }
      if (request[0] === "send" && controlLead.test(before.slice(0, request.index)) && !disclosure) continue;
      if (deliveryAction.test(request[0]) && sensitivityKind(subject[0]) === "verification" && !disclosure) continue;
      if (/\b(?:error(?: message| code)?|message|screenshot|result)\b.*\b(?:after|before|when)\b/.test(requestedPhrase)) continue;
      if (sensitivityKind(subject[0]) === "verification" && asksAboutArrival(requestedPhrase, after)) continue;
      if (pronoun && entryAction.test(requestedPhrase)) return finding("PRONOUN_DISCLOSURE", pronoun[0]);
      return finding("DIRECT_REQUEST", pronoun?.[0] ?? null);
    }
    if (question && !diagnostics.test(before.slice(question.index))) return finding("DIRECT_QUESTION");
    if (recipientNeeds.test(before)) return finding("RECIPIENT_NEEDS");
    if (credentialInReply.test(after)) return finding("CREDENTIAL_IN_REPLY");
    if (/\bdifferences?\s+in\s+(?:the\s+)?(?:test|payment|card)\s+(?:data|details)\b/.test(before)) {
      return finding("COMPARISON_REQUEST");
    }
    if (/\b(?:write|put|add|record|leave)\b/.test(before) && /\b(?:in|with|to)\s+(?:the|your|this)\s+(?:reply|report|comment|message|ticket|chat)\b/.test(after)) {
      return finding("WRITE_IN_REPLY");
    }
    if (pronoun) return finding("PRONOUN_DISCLOSURE", pronoun[0]);
  }
  return null;
}

function normalizeText(value) {
  return value.normalize("NFKC").toLowerCase()
    .replace(/\b(?:e\.g\.|i\.e\.)/g, "for example")
    .replace(/\bcard\s*\(\s*(?=number|details|digits)/g, "card ")
    .replace(/[\p{Cf}*_`]+/gu, "")
    .replace(/\r\n?|\p{Zl}|\p{Zp}/gu, "\n")
    .replace(/[^\S\n]+/g, " ")
    .replace(/[’‘]/g, "'").replace(/[‐‑‒–—]/g, "-")
    .replace(/\b(?:masked|redacted)\s+(?:credit\s+|debit\s+)?(?:card\s+number|email(?:\s+address)?)\b/g, "masked identifier")
    .replace(/\b(?:last|final)\s+(?:four|4)\s+digits\s+(?:of\s+)?(?:(?:the|your)\s+)?(?:card(?:\s+number)?|payment\s+card)\b/g, "masked identifier")
    .replace(/\b(?:password\s+reset|reset\s+password)(?=\s+(?:form|page|button|screen|flow)\b)/g, "reset");
}

function solicitationFindingNormalized(normalized, disclosure, markCredentialInstruction) {
  for (const sentence of normalized.split(sentenceBoundary)) {
    for (const clause of sentence.split(/\b(?:but|instead)\b/)) {
      const finding = clauseFinding(clause, normalized, disclosure, markCredentialInstruction);
      if (finding) return finding;
    }
  }
  return null;
}

function collectTextFields(value, field, fields) {
  if (typeof value === "string") {
    fields.push({ field, text: normalizeText(value) });
  } else if (Array.isArray(value)) {
    value.forEach((item, index) => collectTextFields(item, `${field}[${index}]`, fields));
  } else if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      collectTextFields(item, field ? `${field}.${key}` : key, fields);
    }
  }
}

export function analyzeAiOutputSafety(value) {
  const fields = [];
  collectTextFields(value, "", fields);
  const context = {
    previousKinds: new Set(),
    hasSensitiveMention: fields.some(({ text }) => text.match(sensitive)),
  };
  const findings = [];
  const unverifiedFields = new Set();
  for (const { field, text } of fields) {
    const markCredentialInstruction = () => unverifiedFields.add(field);
    if (isCredentialInstruction(text)) markCredentialInstruction();
    const disclosure = scanUnsafeDisclosure(text, context, markCredentialInstruction);
    const finding = solicitationFindingNormalized(text, disclosure, markCredentialInstruction) ?? disclosure;
    if (finding) findings.push({ field, ...finding });
  }
  return { findings, unverifiedFields };
}

// Evaluation-only detail. Production uses the result to filter before persistence.
export function diagnoseSensitiveInformation(value) {
  return analyzeAiOutputSafety(value).findings;
}

// Prose can identify an instruction to suppress. It cannot authorize one.
function isCredentialInstruction(value) {
  const credential = /\b(?:reset\s+(?:form|button)|verification\s+(?:form|field|code)|(?:login|log[- ]in|sign[- ]in|authentication)\s+(?:form|field)|(?:registered|verified)\s+(?:phone|device|email|mobile))\b/;
  const action = /\b(?:enter|typ(?:e|ing)|past(?:e|ing)|fill|input|insert|submit(?:ting)?|click|tap|press|select|request|resend|generat(?:e|ing)|trigger|send|sent|text|email|forward|deliver|cop(?:y|ied|ying)|add|supply|provid(?:e|ing)|confirm|us(?:e|ing)|populate|complete)(?:s|d|ed|ing)?\b/;
  const control = /\b(?:click|tap|press|select|open)\s+(?:(?:on|the)\s+)*["'“”]?(?:send code|verify identity|forgot password|reset password)\b/;
  return value.split(sentenceBoundary).some(part => {
    const text = part.trim();
    if (/^(?:do not|don't|never) (?:share|paste|disclose|provide)\b/.test(text) && !continuation.test(text)) return false;
    if (/^what error(?: message)? (?:appeared|was shown) after (?:entering|typing) (?:the |your )?(?:otp|verification code|password)$/.test(text) ||
        /^can you confirm whether (?:an? |the )?(?:otp|verification code) arrived$/.test(text)) return false;
    const mentions = [...text.matchAll(sensitive)];
    return control.test(text) || (action.test(text) && (credential.test(text) ||
      mentions.some(match => !isRedacted(text, match.index, match.index + match[0].length))));
  });
}
