package.path = package.path
    .. ";?.lua"
    .. ";?/init.lua"

local LuaBootstrap = require("core.lua_bootstrap")
LuaBootstrap.SetupFromSource(debug.getinfo(1, "S").source)

io = io or {}
os = os or {}

io.read = io.read or function()
    return nil
end

io.open = io.open or function()
    return nil, "browser io.open is not ready"
end

os.execute = os.execute or function()
    return nil
end

print = function(...)
    return nil
end

require("core.battle_types")
require("core.battle_enum")
require("core.battle_default_types")

local JSON = require("utils.json")
local Logger = require("utils.logger")
local WebFiles = require("web_generated_files")

Logger.SetLogLevel(Logger.LOG_LEVELS.ERROR)

local function createVirtualFile(path)
    local content = WebFiles[path]
        or WebFiles[path:gsub("\\", "/")]
        or WebFiles[path:gsub("^%./", "")]
        or WebFiles[path:gsub("^%.%./", "")]

    if not content then
        return nil
    end

    local cursor = 1
    return {
        read = function(_, mode)
            local effectiveMode = mode or "*l"
            if effectiveMode == "*a" or effectiveMode == "*all" then
                if cursor > #content then
                    return ""
                end
                local chunk = content:sub(cursor)
                cursor = #content + 1
                return chunk
            end

            if effectiveMode == "*l" then
                if cursor > #content then
                    return nil
                end
                local newline = content:find("\n", cursor, true)
                if not newline then
                    local chunk = content:sub(cursor)
                    cursor = #content + 1
                    return chunk
                end
                local chunk = content:sub(cursor, newline - 1)
                cursor = newline + 1
                return chunk
            end

            return nil
        end,
        close = function()
            return true
        end
    }
end

do
    local originalIoOpen = io.open
    io.open = function(path, mode)
        local normalized = tostring(path or ""):gsub("\\", "/")
        local openMode = mode or "r"
        if openMode ~= "r" and openMode ~= "rb" then
            return nil, "browser io.open is read-only"
        end

        local virtualFile = createVirtualFile(normalized)
        if virtualFile then
            return virtualFile
        end

        if originalIoOpen then
            return originalIoOpen(path, mode)
        end

        return nil, "file not found"
    end
end

local Runtime = require("runtime.browser_battle_runtime")
local RunRuntime = require("roguelike.roguelike_run")

MiniBattleWebApi = {}

local function safeCall(fn)
    local ok, result = xpcall(fn, function(err)
        local trace = ""
        if debug and debug.traceback then
            trace = debug.traceback("", 2)
        end

        return {
            message = tostring(err),
            errType = type(err),
            trace = trace,
        }
    end)
    if not ok then
        if type(result) == "table" then
            local message = (result.message or "unknown error")
                .. " [type=" .. tostring(result.errType) .. "]"
            if result.trace and result.trace ~= "" then
                message = message .. "\n" .. tostring(result.trace)
            end
            error(message)
        end
        error(tostring(result))
    end
    return result
end

local GridBattleDemo = require("runtime.grid_battle_demo")

function MiniBattleWebApi.grid_battle_setup()
    return safeCall(function()
        return JSON.JsonEncode(GridBattleDemo.Setup())
    end)
end

function MiniBattleWebApi.grid_battle_start(deploymentJson)
    return safeCall(function()
        return JSON.JsonEncode(GridBattleDemo.Start(JSON.JsonDecode(deploymentJson)))
    end)
end

function MiniBattleWebApi.grid_battle_preview(deploymentJson)
    return safeCall(function()
        return JSON.JsonEncode(GridBattleDemo.Preview(JSON.JsonDecode(deploymentJson)))
    end)
end

function MiniBattleWebApi.grid_battle_tick()
    return safeCall(function()
        return JSON.JsonEncode(GridBattleDemo.Tick())
    end)
end

function MiniBattleWebApi.init_battle(configJson)
    return safeCall(function()
        local config = nil
        if configJson and configJson ~= "" then
            config = JSON.JsonDecode(configJson)
        end
        local ok, result = pcall(Runtime.init, config)
        if not ok then
            error("Runtime.init failed [type=" .. type(result) .. "] " .. tostring(result))
        end
        return JSON.JsonEncode(result)
    end)
end

function MiniBattleWebApi.tick(deltaJson)
    return safeCall(function()
        local payload = nil
        if deltaJson and deltaJson ~= "" then
            payload = JSON.JsonDecode(deltaJson)
        end
        local deltaMs = payload and payload.deltaMs or 16
        return JSON.JsonEncode(Runtime.tick(deltaMs))
    end)
end

function MiniBattleWebApi.get_snapshot()
    return safeCall(function()
        return JSON.JsonEncode(Runtime.getSnapshot())
    end)
end

function MiniBattleWebApi.queue_command(commandJson)
    return safeCall(function()
        local command = JSON.JsonDecode(commandJson)
        return JSON.JsonEncode({
            accepted = Runtime.queueCommand(command),
        })
    end)
end

function MiniBattleWebApi.restart_battle(configJson)
    return safeCall(function()
        local config = nil
        if configJson and configJson ~= "" then
            config = JSON.JsonDecode(configJson)
        end
        return JSON.JsonEncode(Runtime.restart(config))
    end)
end

function MiniBattleWebApi.deploy_run_grid_battle(payloadJson)
    return safeCall(function()
        local payload = JSON.JsonDecode(payloadJson)
        local ok, result = RunRuntime.DeployGridBattle(payload.deployment, payload.preview)
        if not ok then error(result) end
        return JSON.JsonEncode(result)
    end)
end

function MiniBattleWebApi.tick_run_grid_battle()
    return safeCall(function()
        return JSON.JsonEncode(RunRuntime.TickGridBattle())
    end)
end

function MiniBattleWebApi.start_run(configJson)
    return safeCall(function()
        local config = nil
        if configJson and configJson ~= "" then
            config = JSON.JsonDecode(configJson)
        end
        return JSON.JsonEncode(RunRuntime.StartRun(config))
    end)
end

function MiniBattleWebApi.tick_run(deltaJson)
    return safeCall(function()
        local payload = nil
        if deltaJson and deltaJson ~= "" then
            payload = JSON.JsonDecode(deltaJson)
        end
        local deltaMs = payload and payload.deltaMs or 16
        return JSON.JsonEncode(RunRuntime.Tick(deltaMs))
    end)
end

-- 合并 tick + lite snapshot：单次 fengari↔JS 调用直接返回战斗段所需的最小快照，
-- 避免每帧再走一次 get_run_snapshot（其全量 JSON 开销在手机高倍速下尤其明显）。
function MiniBattleWebApi.tick_run_combined(deltaJson)
    return safeCall(function()
        local payload = nil
        if deltaJson and deltaJson ~= "" then
            payload = JSON.JsonDecode(deltaJson)
        end
        local deltaMs = payload and payload.deltaMs or 16
        local events = RunRuntime.Tick(deltaMs)
        local snapshot = RunRuntime.GetSnapshot({ lite = true })
        return JSON.JsonEncode({
            events = events or {},
            snapshot = snapshot,
        })
    end)
end

function MiniBattleWebApi.get_run_snapshot()
    return safeCall(function()
        return JSON.JsonEncode(RunRuntime.GetSnapshot())
    end)
end

function MiniBattleWebApi.choose_path(payloadJson)
    return safeCall(function()
        local payload = JSON.JsonDecode(payloadJson)
        local ok, reason = RunRuntime.ChoosePath(payload and payload.nodeId)
        return JSON.JsonEncode({
            accepted = ok,
            reason = reason,
        })
    end)
end

function MiniBattleWebApi.enter_node()
    return safeCall(function()
        local ok, reason = RunRuntime.EnterCurrentNode()
        return JSON.JsonEncode({
            accepted = ok,
            reason = reason,
        })
    end)
end

function MiniBattleWebApi.choose_reward(payloadJson)
    return safeCall(function()
        local payload = JSON.JsonDecode(payloadJson)
        local ok, reason = RunRuntime.ChooseReward(payload and payload.index)
        return JSON.JsonEncode({
            accepted = ok,
            reason = reason,
        })
    end)
end

function MiniBattleWebApi.choose_event_option(payloadJson)
    return safeCall(function()
        local payload = JSON.JsonDecode(payloadJson)
        local ok, reason = RunRuntime.ChooseEventOption(payload and payload.optionId)
        return JSON.JsonEncode({
            accepted = ok,
            reason = reason,
        })
    end)
end

function MiniBattleWebApi.continue_event()
    return safeCall(function()
        local ok, reason = RunRuntime.ContinueEvent()
        return JSON.JsonEncode({
            accepted = ok,
            reason = reason,
        })
    end)
end

function MiniBattleWebApi.shop_buy(payloadJson)
    return safeCall(function()
        local payload = JSON.JsonDecode(payloadJson)
        local ok, reason = RunRuntime.ShopBuy(payload and payload.goodsId)
        return JSON.JsonEncode({
            accepted = ok,
            reason = reason,
        })
    end)
end

function MiniBattleWebApi.shop_refresh()
    return safeCall(function()
        local ok, reason = RunRuntime.ShopRefresh()
        return JSON.JsonEncode({
            accepted = ok,
            reason = reason,
        })
    end)
end

function MiniBattleWebApi.shop_leave()
    return safeCall(function()
        local ok, reason = RunRuntime.ShopLeave()
        return JSON.JsonEncode({
            accepted = ok,
            reason = reason,
        })
    end)
end

function MiniBattleWebApi.promote_bench_hero(payloadJson)
    return safeCall(function()
        local payload = JSON.JsonDecode(payloadJson)
        local ok, reason = RunRuntime.PromoteBenchHero(payload and payload.benchRosterId)
        return JSON.JsonEncode({
            accepted = ok,
            reason = reason,
        })
    end)
end

function MiniBattleWebApi.swap_bench_with_team(payloadJson)
    return safeCall(function()
        local payload = JSON.JsonDecode(payloadJson)
        local ok, reason = RunRuntime.SwapBenchWithTeam(payload and payload.benchRosterId, payload and payload.teamRosterId)
        return JSON.JsonEncode({
            accepted = ok,
            reason = reason,
        })
    end)
end

function MiniBattleWebApi.camp_choose(payloadJson)
    return safeCall(function()
        local payload = JSON.JsonDecode(payloadJson)
        local ok, reason = RunRuntime.CampChoose(payload and payload.actionId)
        return JSON.JsonEncode({
            accepted = ok,
            reason = reason,
        })
    end)
end

function MiniBattleWebApi.stair_use()
    return safeCall(function()
        local ok, reason = RunRuntime.StairUse()
        return JSON.JsonEncode({
            accepted = ok,
            reason = reason,
        })
    end)
end

function MiniBattleWebApi.stair_leave()
    return safeCall(function()
        local ok, reason = RunRuntime.StairLeave()
        return JSON.JsonEncode({
            accepted = ok,
            reason = reason,
        })
    end)
end

function MiniBattleWebApi.queue_run_battle_command(payloadJson)
    return safeCall(function()
        local payload = JSON.JsonDecode(payloadJson)
        return JSON.JsonEncode({
            accepted = RunRuntime.QueueBattleCommand(payload),
        })
    end)
end

function MiniBattleWebApi.play_card(payloadJson)
    return safeCall(function()
        local payload = JSON.JsonDecode(payloadJson)
        local ok, result = RunRuntime.PlayCard(payload and payload.cardUid, payload and payload.targetId)
        local response = {
            accepted = ok,
        }
        if ok then
            response.result = result
            response.events = result and result.events or {}
        else
            response.reason = result
        end
        return JSON.JsonEncode(response)
    end)
end

function MiniBattleWebApi.end_turn()
    return safeCall(function()
        local ok, result = RunRuntime.EndTurn()
        local response = {
            accepted = ok,
        }
        if ok then
            response.result = result
            response.events = result and result.events or {}
        else
            response.reason = result
        end
        return JSON.JsonEncode(response)
    end)
end

function MiniBattleWebApi.restart_run(configJson)
    return safeCall(function()
        local config = nil
        if configJson and configJson ~= "" then
            config = JSON.JsonDecode(configJson)
        end
        return JSON.JsonEncode(RunRuntime.RestartRun(config))
    end)
end
