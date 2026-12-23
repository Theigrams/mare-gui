-- mare-gui-managed-plugin: mare-gui-auto-title v1
-- Managed by mare-gui. To customize without automatic updates, remove or edit line 1.

local TITLE_SYSTEM_PROMPT = table.concat({
	"Generate a concise, descriptive session title for the conversation below.",
	"Rules:",
	"- Match the primary language of the user's message (3-8 words in English, or 4-14 characters in Chinese/CJK).",
	"- Output ONLY the plain title on a single line.",
	"- Do NOT wrap in quotes, backticks, or markdown.",
	"- Do NOT include prefixes like 'Title:' or trailing punctuation.",
}, "\n")

local MAX_ATTEMPTED_TRACKED = 512

local function trim(s)
	if type(s) ~= "string" then
		return ""
	end
	return (s:gsub("^%s+", ""):gsub("%s+$", ""))
end

local function cut_chars(s, max_chars)
	if type(s) ~= "string" or s == "" then
		return ""
	end
	if mare and mare.text and type(mare.text.cut) == "function" then
		local ok, cut = pcall(mare.text.cut, s, max_chars, { unit = "chars" })
		if ok and type(cut) == "string" then
			return cut
		end
	end
	if #s <= max_chars then
		return s
	end
	return s:sub(1, max_chars)
end

local function extract_message_text(msg)
	if type(msg) ~= "table" then
		return ""
	end
	local content = msg.content
	if type(content) == "string" then
		return trim(content)
	end
	if type(content) ~= "table" then
		return ""
	end
	local parts = {}
	for _, block in ipairs(content) do
		if type(block) == "table" and block.type == "text" and type(block.text) == "string" then
			local piece = trim(block.text)
			if piece ~= "" then
				parts[#parts + 1] = piece
			end
		end
	end
	return trim(table.concat(parts, "\n"))
end

local function is_non_empty_string(v)
	return type(v) == "string" and v:match("%S") ~= nil
end

local function strip_wrapping_delimiters(s)
	local pairs_to_strip = {
		{ '"', '"' },
		{ "'", "'" },
		{ "`", "`" },
		{ "**", "**" },
		{ "*", "*" },
		{ "\226\128\156", "\226\128\157" }, -- “ ”
		{ "\227\128\140", "\227\128\141" }, -- 「 」
		{ "\227\128\142", "\227\128\143" }, -- 『 』
		{ "\227\128\138", "\227\128\139" }, -- 《 》
	}
	local changed = true
	while changed and s ~= "" do
		changed = false
		for _, pair in ipairs(pairs_to_strip) do
			local open_tok, close_tok = pair[1], pair[2]
			if
				#s > (#open_tok + #close_tok)
				and s:sub(1, #open_tok) == open_tok
				and s:sub(-#close_tok) == close_tok
			then
				s = trim(s:sub(#open_tok + 1, #s - #close_tok))
				changed = true
			end
		end
	end
	return s
end

local function sanitize_title(raw)
	if type(raw) ~= "string" then
		return nil
	end
	local line = nil
	for candidate in (raw .. "\n"):gmatch("([^\r\n]*)\r?\n") do
		local cleaned = trim(candidate)
		if cleaned ~= "" then
			line = cleaned
			break
		end
	end
	if not line then
		return nil
	end

	-- Strip leading markdown heading / bullet markers and common title prefixes.
	line = line:gsub("^#+%s*", "")
	line = line:gsub("^[-*]%s+", "")
	line = line:gsub("^[Tt][Ii][Tt][Ll][Ee]%s*:%s*", "")
	line = line:gsub("^\230\160\135\233\162\152%s*[:\239\188\154]%s*", "") -- 标题: / 标题：
	line = trim(line)
	line = strip_wrapping_delimiters(line)
	line = line:gsub("%s+", " ")

	-- Strip trailing ASCII and CJK sentence punctuation.
	local trailing_patterns = {
		"[%.%!%?:;]+$",
		"\227\128\130+$", -- 。
		"\239\188\129+$", -- ！
		"\239\188\159+$", -- ？
		"\239\188\154+$", -- ：
		"\239\188\155+$", -- ；
	}
	local trimmed_punct = true
	while trimmed_punct and line ~= "" do
		trimmed_punct = false
		for _, pat in ipairs(trailing_patterns) do
			local next_line, count = line:gsub(pat, "")
			if count > 0 then
				line = trim(next_line)
				trimmed_punct = true
			end
		end
	end

	line = trim(cut_chars(line, 60))
	if line == "" then
		return nil
	end
	return line
end

local function safe_log(level, msg)
	if mare and type(mare.log) == "function" then
		pcall(mare.log, level, "[mare-gui-auto-title] " .. tostring(msg))
	end
end

return {
	name = "mare-gui-auto-title",
	inject = { "session", "agent", "llm", "bus", "task" },
	contracts = {
		["mare-gui-auto-title"] = {
			owner = "mare-gui-auto-title",
			events = {
				["session-named"] = {
					doc = "Emitted when mare-gui-auto-title assigns a generated session title.",
					mode = "emit",
					expose = "both",
					delivery = "required",
					ignorable = true,
					data = {
						type = "object",
						properties = {
							session_id = { type = "string" },
							name = { type = "string" },
						},
						required = { "session_id", "name" },
						additionalProperties = false,
					},
					example = { session_id = "sess-1", name = "Fix cache invalidation" },
				},
			},
		},
	},
	config_schema = {
		enabled = {
			type = "boolean",
			default = true,
			apply = "next_op",
			desc = "Automatically generate a short session title after the first completed turn.",
		},
		model = {
			type = "string",
			default = "",
			apply = "next_op",
			desc = "Optional model ref (provider/model) for auto-titling; empty uses the session's current model.",
		},
	},
	apply = function(ctx, cfg)
		if mare and mare.mode == "child" then
			return
		end
		if mare and mare.args and mare.args.no_session then
			return
		end

		local attempted = {}
		local attempted_count = 0

		local function mark_attempted(sid)
			if attempted[sid] then
				return
			end
			if attempted_count >= MAX_ATTEMPTED_TRACKED then
				attempted = {}
				attempted_count = 0
			end
			attempted[sid] = true
			attempted_count = attempted_count + 1
		end

		ctx:on("turn/completed", function(ev)
			if not cfg or cfg.enabled ~= true then
				return
			end
			if type(ev) ~= "table" or ev.status ~= "completed" then
				return
			end

			local ok_info, info = pcall(ctx.session.info, ctx.session)
			if not ok_info or type(info) ~= "table" then
				return
			end
			local target_sid = info.session_id
			if
				not is_non_empty_string(target_sid)
				or info.readonly
				or info.ephemeral
				or is_non_empty_string(info.name)
				or attempted[target_sid]
			then
				return
			end

			local ok_msgs, msgs = pcall(ctx.agent.messages, ctx.agent)
			if not ok_msgs or type(msgs) ~= "table" then
				return
			end

			local user_text = ""
			local assistant_text = ""
			for _, m in ipairs(msgs) do
				if type(m) == "table" then
					if user_text == "" and m.role == "user" and not m.notification then
						user_text = extract_message_text(m)
					elseif assistant_text == "" and m.role == "assistant" then
						assistant_text = extract_message_text(m)
					end
					if user_text ~= "" and assistant_text ~= "" then
						break
					end
				end
			end

			if assistant_text == "" and type(ev.text) == "string" then
				assistant_text = trim(ev.text)
			end

			if user_text == "" then
				return
			end

			mark_attempted(target_sid)

			local user_excerpt = cut_chars(user_text, 800)
			local assistant_excerpt = cut_chars(assistant_text, 400)

			ctx:spawn(function()
				local run_ok, run_err = pcall(function()
					if not cfg or cfg.enabled ~= true then
						return
					end

					local model = nil
					if is_non_empty_string(cfg.model) then
						local trimmed_ref = trim(cfg.model)
						local ok_res, resolved = pcall(ctx.llm.resolve, ctx.llm, trimmed_ref)
						if ok_res and resolved then
							model = resolved
						end
					end
					if not model then
						local ok_cur, current = pcall(ctx.llm.current, ctx.llm)
						if ok_cur and current then
							model = current
						end
					end
					if not model then
						return
					end

					local eff = nil
					if type(ctx.llm.clamp_effort) == "function" then
						local ok_e1, e1 = pcall(ctx.llm.clamp_effort, ctx.llm, model, "off")
						if ok_e1 and e1 ~= nil then
							eff = e1
						else
							local ok_e2, e2 = pcall(ctx.llm.clamp_effort, ctx.llm, model, "minimal")
							if ok_e2 and e2 ~= nil then
								eff = e2
							else
								local ok_e3, e3 = pcall(ctx.llm.clamp_effort, ctx.llm, model, "low")
								if ok_e3 and e3 ~= nil then
									eff = e3
								end
							end
						end
					end

					local prompt = "User message:\n" .. user_excerpt
					if assistant_excerpt ~= "" then
						prompt = prompt .. "\n\nAssistant reply:\n" .. assistant_excerpt
					end

					local req = {
						model = model,
						purpose = "title",
						system = TITLE_SYSTEM_PROMPT,
						messages = {
							{ role = "user", content = { { type = "text", text = prompt } } },
						},
						tools = {},
						max_tokens = 64,
						cache = false,
						session_id = target_sid,
						idle_timeout_ms = 20000,
					}
					if eff ~= nil then
						req.effort = eff
					end

					local ok_llm, res = pcall(ctx.llm.complete, ctx.llm, req)
					if not ok_llm or type(res) ~= "table" then
						safe_log("debug", "title completion failed: " .. tostring(res))
						return
					end
					if res.stop_reason == "error" or res.stop_reason == "aborted" then
						return
					end

					local ok_txt, raw_text = pcall(ctx.llm.text_of, ctx.llm, res)
					if not ok_txt or type(raw_text) ~= "string" then
						return
					end

					local title = sanitize_title(raw_text)
					if not title then
						return
					end

					-- Re-verify enabled state, session identity, and unnamed status before committing.
					if not cfg or cfg.enabled ~= true then
						return
					end
					local ok_cur, cur = pcall(ctx.session.info, ctx.session)
					if not ok_cur or type(cur) ~= "table" then
						return
					end
					if cur.session_id ~= target_sid or is_non_empty_string(cur.name) then
						return
					end

					local ok_upd, upd_err = pcall(ctx.session.update, ctx.session, title, {
						expected_revision = 0,
					})
					if ok_upd then
						if ctx.bus and type(ctx.bus.emit) == "function" then
							pcall(ctx.bus.emit, ctx.bus, "mare-gui-auto-title/session-named", {
								session_id = target_sid,
								name = title,
							})
						end
					else
						local err_str = tostring(upd_err)
						if not err_str:find("revision_conflict", 1, true) then
							safe_log("warn", "failed to save session title: " .. err_str)
						end
					end
				end)

				if not run_ok then
					safe_log("warn", "unexpected error in auto-title task: " .. tostring(run_err))
				end
			end)
		end)
	end,
}
