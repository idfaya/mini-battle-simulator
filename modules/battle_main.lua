---
--- Battle Main Module
--- 战斗主模块 - 战斗的入口点和主循环控制
--- 适用于命令行环境，不依赖 Unity 协程
---

local Logger = require("utils.logger")
local BattleTimer = require("core.battle_timer")
local BattleEvent = require("core.battle_event")
local BattleMath = require("core.battle_math")
local BattleFormation = require("modules.battle_formation")
local BattleGrid = require("modules.battle_grid")
local BattleActionOrder = require("modules.battle_action_order")
local BattleAttribute = require("modules.battle_attribute")
local BattleSkill = require("modules.battle_skill")
local BattleBuff = require("modules.battle_buff")
local BattleEnergy = require("modules.battle_energy")
local BattleDmgHeal = require("modules.battle_dmg_heal")
local BattlePassiveSkill = require("modules.battle_passive_skill")
local SkillTimeline = require("core.skill_timeline")
local BattleVisualEvents = require("ui.battle_visual_events")
local ConsoleRenderer = require("ui.console_renderer")
local BattleRhythmConfig = require("config.battle_rhythm_config")
local EnemyData = require("config.enemy_data")

---@class BattleMain
local BattleMain = {}

-- AI 评分默认参数（仅作 fallback；具体技能通过 skill.ai 字段调优）
local AI_DEFAULT_PRESSURE_HP_RATIO = 0.78
local AI_DEFAULT_FRONTLINE_HP_RATIO = 0.62

-- ==================== 状态变量 ====================

-- 战斗是否正在运行
local isRunning = false

-- 战斗是否暂停
local isPaused = false

-- 更新间隔（秒）
local updateInterval = 0  -- 默认无间隔，每次调用都执行

-- 上次更新时间戳
local lastUpdateTime = 0

-- 战斗开始状态
local battleBeginState = nil

-- 战斗结束回调函数
local onBattleEndCallback = nil

-- 当前战斗状态
local currentBattleState = E_BATTLE_STATE.PREPARE

-- 最大战斗回合数
local MAX_BATTLE_ROUNDS = 100

-- 当前回合数
local currentRound = 0
local roundParticipants = {}
local roundActed = {}

-- 战斗结果
local battleResult = {
    winner = nil,  -- "left", "right", "draw", nil
    isFinished = false,
    reason = nil,  -- 结束原因
}

local currentAction = nil
local actionPostGapRemainingMs = 0
local queuedUltimateByHero = {}
local battleFlowState = nil

local function SafeClock()
    local ok, result = pcall(function()
        if os and os.clock then
            return os.clock()
        end
        return 0
    end)

    if ok and type(result) == "number" then
        return result
    end

    return 0
end

local function NormalizeBoolean(value, defaultValue)
    if type(value) == "boolean" then
        return value
    end
    if type(value) == "number" then
        return value ~= 0
    end
    if type(value) == "string" then
        local normalized = string.lower(value)
        if normalized == "true" or normalized == "1" or normalized == "yes" then
            return true
        end
        if normalized == "false" or normalized == "0" or normalized == "no" then
            return false
        end
    end
    return defaultValue
end

local function ShallowCopyTable(source)
    local result = {}
    for key, value in pairs(source or {}) do
        result[key] = value
    end
    return result
end

local function GuessEnemyLevel(beginState)
    local stateLevel = tonumber(beginState and beginState.level)
    if stateLevel and stateLevel > 0 then
        return math.floor(stateLevel)
    end
    for _, heroData in ipairs((beginState and beginState.teamRight) or {}) do
        local heroLevel = tonumber(heroData and (heroData._level or heroData.level))
        if heroLevel and heroLevel > 0 then
            return math.floor(heroLevel)
        end
    end
    return nil
end

local function NormalizeReserveUnit(entry, fallbackLevel)
    if entry == nil then
        return nil
    end

    if type(entry) == "table" then
        local directHeroData = entry.hp ~= nil
            or entry.maxHp ~= nil
            or entry.skillsConfig ~= nil
            or entry.skills ~= nil
            or entry.name ~= nil
        if directHeroData then
            return ShallowCopyTable(entry)
        end

        local enemyId = tonumber(entry.enemyId or entry.enemy_id or entry.id or entry.configId or entry.heroId)
        if enemyId then
            local heroData = EnemyData.ConvertToHeroData(enemyId, tonumber(entry.level or entry._level or fallbackLevel))
            if heroData then
                for key, value in pairs(entry) do
                    heroData[key] = value
                end
                heroData.id = heroData.id or enemyId
                return heroData
            end
        end
        return ShallowCopyTable(entry)
    end

    local enemyId = tonumber(entry)
    if enemyId then
        return EnemyData.ConvertToHeroData(enemyId, tonumber(fallbackLevel))
    end

    return nil
end

local function NormalizeBattleFlowState(beginState)
    local fallbackEnemyLevel = GuessEnemyLevel(beginState)
    local reserveInput = beginState and (
        beginState.enemyReserve
        or beginState.enemy_reserve
        or beginState.reserveUnits
        or beginState.reserve_units
        or beginState.enemyReserveIds
        or beginState.reserveEnemyIds
    ) or nil
    local reserveQueue = {}
    if type(reserveInput) == "table" then
        for _, entry in ipairs(reserveInput) do
            local unitData = NormalizeReserveUnit(entry, fallbackEnemyLevel)
            if unitData then
                reserveQueue[#reserveQueue + 1] = unitData
            end
        end
    end

    local refreshTurns = math.max(0, math.floor(tonumber(beginState and (beginState.refreshTurns or beginState.refresh_turns)) or 0))
    local winRule = beginState and (beginState.winRule or beginState.win_rule) or nil
    local loseRule = beginState and (beginState.loseRule or beginState.lose_rule) or nil
    local bossId = beginState and (beginState.bossId or beginState.boss_id) or nil
    local spawnOrder = beginState and (beginState.spawnOrder or beginState.spawn_order) or "back_first_then_front"
    local initialEnergy = beginState and beginState.initialEnergy
    if initialEnergy == nil then
        initialEnergy = BattleEnergy.GetDefaultInitialEnergy()
    end

    return {
        enemyReserveQueue = reserveQueue,
        refreshTurns = refreshTurns,
        refreshOnClear = NormalizeBoolean(beginState and (beginState.refreshOnClear or beginState.refresh_on_clear), false),
        winRule = winRule or "reserve_empty_and_board_clear",
        loseRule = loseRule or "all_hero_dead",
        bossId = bossId,
        spawnOrder = spawnOrder,
        initialEnergy = tonumber(initialEnergy) or 0,
        lastPeriodicRefreshRound = 0,
        lastClearRefreshRound = 0,
        totalSpawned = 0,
    }
end

local function BuildHeroAttributeMap(hero)
    return {
        [BattleAttribute.ATTR_ID.HP] = hero.maxHp or hero.hp or 100,
        [BattleAttribute.ATTR_ID.ATK] = hero.hit or hero.atk or 0,
        [BattleAttribute.ATTR_ID.DMG_REDUCE] = hero.damageReduce or 0,
        [BattleAttribute.ATTR_ID.DMG_INCREASE] = hero.damageIncrease or 0,
    }
end

local function PublishCombatLog(message, extra)
    BattleEvent.Publish("CombatLog", {
        message = message,
        extra = extra or {},
    })
end

local function MatchesBossIdentifier(heroOrData)
    local flow = battleFlowState
    if not flow then
        return false
    end

    local bossId = flow.bossId
    if bossId ~= nil and bossId ~= "" then
        local expected = tostring(bossId)
        local candidates = {
            heroOrData and heroOrData.id,
            heroOrData and heroOrData.configId,
            heroOrData and heroOrData.enemyId,
            heroOrData and heroOrData.heroId,
        }
        for _, candidate in ipairs(candidates) do
            if candidate ~= nil and tostring(candidate) == expected then
                return true
            end
        end
        return false
    end

    local monsterType = tonumber(heroOrData and (heroOrData._monsterType or heroOrData.monsterType)) or 0
    return monsterType == 2
end

local function HasAliveBossOnBoard()
    local _, teamRight = BattleFormation.GetTeams()
    for _, hero in ipairs(teamRight or {}) do
        if hero and hero.isAlive and not hero.isDead and MatchesBossIdentifier(hero) then
            return true
        end
    end
    return false
end

local function HasBossInReserve()
    local flow = battleFlowState
    if not flow then
        return false
    end
    for _, entry in ipairs(flow.enemyReserveQueue or {}) do
        if MatchesBossIdentifier(entry) then
            return true
        end
    end
    return false
end

-- ==================== 内部函数 ====================

--- 重置所有状态
local function ResetState()
    isRunning = false
    isPaused = false
    lastUpdateTime = 0
    battleBeginState = nil
    onBattleEndCallback = nil
    currentBattleState = E_BATTLE_STATE.PREPARE
    currentRound = 0
    roundParticipants = {}
    roundActed = {}
    queuedUltimateByHero = {}
    battleResult = {
        winner = nil,
        isFinished = false,
        reason = nil,
    }
    currentAction = nil
    actionPostGapRemainingMs = 0
    battleFlowState = nil
end

local function GetHeroBattleId(hero)
    if not hero then
        return nil
    end
    return hero.instanceId or hero.id
end

local function applyBlessRoundDelta(hero, sign)
    if not hero then
        return
    end
    local hitDelta = math.max(0, math.floor(tonumber(hero.blessBattleRoundsHitDelta) or 0)) * sign
    local saveDelta = math.max(0, math.floor(tonumber(hero.blessBattleRoundsSaveDelta) or 0)) * sign
    if hitDelta ~= 0 then
        local baseSpellAttack = tonumber(hero.spellAttack) or tonumber(hero.hit) or 0
        hero.hit = math.max(0, math.floor((hero.hit or 0) + hitDelta))
        hero.spellAttack = math.max(0, math.floor(baseSpellAttack + hitDelta))
        hero.atk = hero.hit
    end
    if saveDelta ~= 0 then
        hero.saveCon = math.max(0, math.floor((hero.saveCon or 0) + saveDelta))
        hero.saveDex = math.max(0, math.floor((hero.saveDex or 0) + saveDelta))
        hero.saveWis = math.max(0, math.floor((hero.saveWis or 0) + saveDelta))
    end
end

local function refreshBattleRoundBlessings()
    local teamLeft = BattleFormation.GetTeams()
    for _, hero in ipairs(teamLeft or {}) do
        local blessRounds = math.max(0, math.floor(tonumber(hero and hero.blessBattleRounds) or 0))
        local shouldApply = blessRounds > 0 and currentRound > 0 and currentRound <= blessRounds
        local isApplied = hero and hero.__blessBattleRoundsApplied == true or false
        if shouldApply and not isApplied then
            applyBlessRoundDelta(hero, 1)
            hero.__blessBattleRoundsApplied = true
        elseif isApplied and not shouldApply then
            applyBlessRoundDelta(hero, -1)
            hero.__blessBattleRoundsApplied = false
        end
    end
end

local ENABLE_ENEMY_ACTION_TRACE = false

local function PublishEnemyActionTrace(stage, hero, extra)
    if not ENABLE_ENEMY_ACTION_TRACE or not hero or hero.isLeft then
        return
    end
    BattleEvent.Publish("DebugCounterTiming", {
        stage = stage,
        source = "modules.battle_main",
        data = {
            heroId = GetHeroBattleId(hero),
            heroName = hero.name,
            isLeft = hero.isLeft,
            hp = hero.hp,
            maxHp = hero.maxHp,
            energy = hero.energy,
            extra = extra or {},
        },
    })
end
-- #endregion

local function BuildOrderedAvailableSkills(hero, availableSkills)
    local ordered = {}
    local orderBySkillId = {}
    local seen = {}

    for index, skill in ipairs(hero and hero.skills or {}) do
        if skill and skill.skillId ~= nil then
            orderBySkillId[tonumber(skill.skillId) or skill.skillId] = index
        end
    end

    for skillId, skill in pairs(availableSkills or {}) do
        if skill then
            local numericSkillId = tonumber(skillId) or tonumber(skill.skillId) or 0
            local dedupeKey = tostring(numericSkillId)
            local skillConfig = skill.config or skill.skillConfig or {}
            local isPassiveRuntime = skill.runtimeKind == "passive"
                or skill.designKind == "feature"
                or skillConfig.runtimeKind == "passive"
            local isHiddenSkill = skill.hidden == true
                or skillConfig.hidden == true
                or skill.skillType == E_SKILL_TYPE_HIDE
            local isPassiveSkill = skill.skillType == E_SKILL_TYPE_PASSIVE or skill.isPassiveActive == true
            if not seen[dedupeKey] and not isPassiveRuntime and not isHiddenSkill and not isPassiveSkill then
                seen[dedupeKey] = true
                table.insert(ordered, {
                    skill = skill,
                    orderIndex = orderBySkillId[numericSkillId] or math.huge,
                    skillId = numericSkillId,
                })
            end
        end
    end

    table.sort(ordered, function(a, b)
        if a.orderIndex ~= b.orderIndex then
            return a.orderIndex < b.orderIndex
        end
        return a.skillId < b.skillId
    end)

    return ordered
end

local function GetTargetMissingHpRatio(target)
    if not target then
        return 0
    end

    local maxHp = math.max(1, tonumber(target.maxHp) or tonumber(target.hp) or 1)
    local hp = math.max(0, tonumber(target.hp) or maxHp)
    return math.max(0, (maxHp - hp) / maxHp)
end

local function GetTargetHpRatio(target)
    if not target then
        return 1
    end

    local maxHp = math.max(1, tonumber(target.maxHp) or tonumber(target.hp) or 1)
    local hp = math.max(0, tonumber(target.hp) or maxHp)
    return hp / maxHp
end

local function SummarizeTargetInjury(targets)
    local injuredCount = 0
    local missingHpRatio = 0

    for _, unit in ipairs(targets or {}) do
        if unit and unit.isAlive and not unit.isDead then
            local missingRatio = GetTargetMissingHpRatio(unit)
            if missingRatio > 0 then
                injuredCount = injuredCount + 1
                missingHpRatio = missingHpRatio + missingRatio
            end
        end
    end

    return injuredCount, missingHpRatio
end

local function HasInjuredAlly(hero)
    local Formation = require("modules.battle_formation")
    for _, ally in ipairs(Formation.GetFriendTeam(hero) or {}) do
        if ally and ally.isAlive and not ally.isDead and GetTargetMissingHpRatio(ally) > 0 then
            return true
        end
    end
    return false
end

local function GetLowestInjuredAlly(hero)
    local Formation = require("modules.battle_formation")
    local picked = nil
    local pickedRatio = 1
    for _, ally in ipairs(Formation.GetFriendTeam(hero) or {}) do
        if ally and ally.isAlive and not ally.isDead and GetTargetMissingHpRatio(ally) > 0 then
            local hpRatio = GetTargetHpRatio(ally)
            if hpRatio < pickedRatio then
                picked = ally
                pickedRatio = hpRatio
            end
        end
    end
    return picked, pickedRatio, math.max(0, 1 - pickedRatio)
end

local function CountAlliesBelowHpRatio(hero, threshold)
    local Formation = require("modules.battle_formation")
    local count = 0
    threshold = tonumber(threshold) or 1
    for _, ally in ipairs(Formation.GetFriendTeam(hero) or {}) do
        if ally and ally.isAlive and not ally.isDead and GetTargetHpRatio(ally) <= threshold then
            count = count + 1
        end
    end
    return count
end

local function HasFrontlinePressure(hero, threshold)
    local Formation = require("modules.battle_formation")
    threshold = tonumber(threshold) or AI_DEFAULT_FRONTLINE_HP_RATIO
    for _, ally in ipairs(Formation.GetFriendTeam(hero) or {}) do
        if ally and ally.isAlive and not ally.isDead then
            local wpType = tonumber(ally.wpType) or 0
            local behind = BattleGrid.IsBehindFrontline(ally)
            local front = behind == false or (behind == nil and wpType > 0 and wpType <= 3)
            if front and GetTargetHpRatio(ally) <= threshold then
                return true
            end
        end
    end
    return false
end

local function IsSupportCastTarget(castTarget)
    return castTarget == E_CAST_TARGET.Self
        or castTarget == E_CAST_TARGET.Alias
        or castTarget == E_CAST_TARGET.AlliesExcludeSelf
        or castTarget == E_CAST_TARGET.AliasPos
end

local function GetSkillAiConfig(skill)
    if not skill then
        return nil
    end
    local ai = skill.ai
    if type(ai) ~= "table" then
        ai = skill.config and skill.config.ai
    end
    if type(ai) ~= "table" then
        return nil
    end
    return ai
end

local function HasSkillAiConfig(skill)
    return GetSkillAiConfig(skill) ~= nil
end

local function IsSupportAiRole(skill)
    local ai = GetSkillAiConfig(skill)
    local role = ai and ai.role
    return role == "heal_self"
        or role == "heal_emergency"
        or role == "buff_aura"
        or role == "hybrid_spark"
end

-- 通用门槛：根据 skill.ai.gates 字段判定能否选择该技能
local function PassAiGates(hero, skill, previewTargets)
    local ai = GetSkillAiConfig(skill)
    local gates = ai and ai.gates
    if type(gates) ~= "table" then
        return true
    end

    if gates.requireSelfInjured and GetTargetMissingHpRatio(hero) <= 0 then
        return false
    end

    if gates.requireSelfHpBelow and GetTargetHpRatio(hero) > tonumber(gates.requireSelfHpBelow) then
        return false
    end

    if gates.requireInjuredAlly and not HasInjuredAlly(hero) then
        return false
    end

    -- preview 目标若是友军，则要求最低血友军达到一定阈值才放（避免半血乱治）
    local primaryTarget = previewTargets and previewTargets[1]
    local previewIsAlly = primaryTarget and hero and primaryTarget.isLeft == hero.isLeft
    if previewIsAlly and gates.previewAllyMustBeBelow then
        local hpRatio = GetTargetHpRatio(primaryTarget)
        if hpRatio > tonumber(gates.previewAllyMustBeBelow) then
            return false
        end
    end

    if gates.requireAllyHpBelow or gates.requireAllyMissingRatio then
        local _, lowestRatio, lowestMissing = GetLowestInjuredAlly(hero)
        local hasHpGate = gates.requireAllyHpBelow ~= nil
        local hasMissingGate = gates.requireAllyMissingRatio ~= nil
        local hpOk = not hasHpGate or lowestRatio <= tonumber(gates.requireAllyHpBelow)
        local missingOk = not hasMissingGate or lowestMissing >= tonumber(gates.requireAllyMissingRatio)
        local passed = false
        if hasHpGate and hasMissingGate then
            passed = hpOk or missingOk
        elseif hasHpGate then
            passed = hpOk
        else
            passed = missingOk
        end
        if not passed then
            return false
        end
    end

    if gates.requirePressuredAlliesAtLeast then
        local pressureBelow = tonumber(gates.allyPressureHpBelow) or AI_DEFAULT_PRESSURE_HP_RATIO
        local pressuredCount = CountAlliesBelowHpRatio(hero, pressureBelow)
        if pressuredCount < tonumber(gates.requirePressuredAlliesAtLeast) then
            -- 备用通过通道：前排压力 + 受伤友军数达标
            local frontHp = tonumber(gates.frontlineFallbackHpBelow)
            local frontInjured = tonumber(gates.frontlineFallbackInjuredAtLeast)
            if frontHp and frontInjured then
                local injuredCount = CountAlliesBelowHpRatio(hero, 0.99)
                if not (HasFrontlinePressure(hero, frontHp) and injuredCount >= frontInjured) then
                    return false
                end
            else
                return false
            end
        end
    end

    -- §AI：限制群体敌方技能必须有足够目标，避免单敌场景下错用 AOE
    if gates.requireEnemyTargetsAtLeast then
        local minTargets = tonumber(gates.requireEnemyTargetsAtLeast) or 0
        local count = previewTargets and #previewTargets or 0
        if count < minTargets then
            return false
        end
    end

    return true
end

-- 通用加分：根据 skill.ai.bonus 字段加权，叠加在桶基础分上
local function ApplyAiBonus(hero, skill, previewTargets, baseScore)
    local ai = GetSkillAiConfig(skill)
    local bonus = ai and ai.bonus
    if type(bonus) ~= "table" then
        return baseScore
    end

    local score = baseScore
    local primaryTarget = previewTargets and previewTargets[1]

    if bonus.baseBonus then
        score = score + tonumber(bonus.baseBonus)
    end

    if bonus.healMissingMul and primaryTarget then
        local missingRatio = GetTargetMissingHpRatio(primaryTarget)
        score = score + math.floor(missingRatio * tonumber(bonus.healMissingMul))
    end

    if bonus.preferAllyBelow and bonus.preferAllyBelowBonus and primaryTarget then
        if GetTargetHpRatio(primaryTarget) <= tonumber(bonus.preferAllyBelow) then
            score = score + tonumber(bonus.preferAllyBelowBonus)
        end
    end

    if bonus.perPressuredAlly and bonus.pressuredAllyHpBelow then
        local pressuredCount = CountAlliesBelowHpRatio(hero, tonumber(bonus.pressuredAllyHpBelow))
        score = score + pressuredCount * tonumber(bonus.perPressuredAlly)
    end

    if bonus.onFrontlinePressure and bonus.frontlinePressureBelow then
        if HasFrontlinePressure(hero, tonumber(bonus.frontlinePressureBelow)) then
            score = score + tonumber(bonus.onFrontlinePressure)
        end
    end

    if bonus.weightMul then
        score = math.floor(score * tonumber(bonus.weightMul))
    end

    return score
end

local function ScoreSkillCandidate(hero, skill, previewTargets)
    local score = 0
    local targetsSelections = skill.targetsSelections
        or skill.config and skill.config.targetsSelections
        or skill.config and skill.config.runtimeData and skill.config.runtimeData.targetsSelections
        or {}
    local castTarget = targetsSelections.castTarget or skill.castTarget or E_CAST_TARGET.Enemy
    local targetCount = #previewTargets
    local primaryTarget = previewTargets[1]

    if skill.skillType == E_SKILL_TYPE_LIMITED then
        score = score + 300
    elseif skill.skillType == E_SKILL_TYPE_ACTIVE then
        score = score + 200
    elseif skill.skillType == E_SKILL_TYPE_NORMAL then
        score = score + 100
    end

    if IsSupportCastTarget(castTarget) or IsSupportAiRole(skill) then
        local injuredCount, allyMissingHpRatio = SummarizeTargetInjury(previewTargets)
        score = score + injuredCount * 20
        score = score + math.floor(allyMissingHpRatio * 100)
    else
        score = score + targetCount * 15
        score = score + math.floor(GetTargetMissingHpRatio(primaryTarget) * 80)
        if targetsSelections.preferLowestHp or targetsSelections.lowestHpFirst or targetsSelections.pickLowestHp then
            score = score + 25
        end
        if targetsSelections.measureType == E_MEASURE_TYPE.AOE then
            score = score + math.max(0, targetCount - 1) * 20
        elseif targetsSelections.measureType == E_MEASURE_TYPE.Muti then
            score = score + math.max(0, targetCount - 1) * 12
        end
    end

    score = ApplyAiBonus(hero, skill, previewTargets, score)

    if tonumber(skill.maxCoolDown) and tonumber(skill.maxCoolDown) > 0 then
        score = score + math.min(tonumber(skill.maxCoolDown) or 0, 6)
    end

    return score
end

local function BuildSkillCandidate(hero, skill, opts)
    opts = opts or {}
    if not hero or not skill or not skill.skillId then
        return nil
    end

    if opts.requireAiConfig and not HasSkillAiConfig(skill) then
        return nil
    end

    if not BattleSkill.CheckSkillCondition(hero, skill) then
        return nil
    end

    local skillId = skill.skillId
    local cd = BattleSkill.GetSkillCurCoolDown(hero, skillId)
    if cd > 0 then
        return nil
    end

    if skill.skillType == E_SKILL_TYPE_LIMITED then
        if not BattleSkill.HasLimitedSkillCharge(hero, skillId) then
            return nil
        end
        if opts.requireLimitedGate and not BattleEnergy.CanCastUltimate(hero, skill) then
            return nil
        end
    end

    local previewTargets = BattleSkill.SelectTarget(hero, skill) or {}
    if #previewTargets == 0 then
        return nil
    end

    if not PassAiGates(hero, skill, previewTargets) then
        return nil
    end

    return {
        skill = skill,
        skillId = skillId,
        previewTargets = previewTargets,
        score = ScoreSkillCandidate(hero, skill, previewTargets),
    }
end

local function PickBestSkillCandidate(hero, orderedSkills, skillType, opts)
    local bestCandidate = nil

    for _, entry in ipairs(orderedSkills or {}) do
        local skill = entry.skill
        if skill and skill.skillType == skillType then
            local candidate = BuildSkillCandidate(hero, skill, opts)
            if candidate then
                candidate.orderIndex = entry.orderIndex
                local shouldReplace = bestCandidate == nil
                    or candidate.score > bestCandidate.score
                    or (candidate.score == bestCandidate.score and candidate.orderIndex < bestCandidate.orderIndex)
                    or (candidate.score == bestCandidate.score and candidate.orderIndex == bestCandidate.orderIndex and candidate.skillId < bestCandidate.skillId)
                if shouldReplace then
                    bestCandidate = candidate
                end
            end
        end
    end

    return bestCandidate
end

local function BuildRoundParticipants()
    local participants = {}
    for _, hero in ipairs(BattleFormation.GetAllHeroes() or {}) do
        local heroId = GetHeroBattleId(hero)
        if hero and heroId and hero.isAlive and not hero.isDead then
            participants[heroId] = true
        end
    end
    return participants
end

local function RegisterSpawnedHero(hero, options)
    if not hero then
        return false
    end

    BattleAttribute.Init(hero, BuildHeroAttributeMap(hero))
    BattleSkill.Init(hero, hero.skillsConfig or {})

    local initialEnergy = tonumber(options and options.initialEnergy) or 0
    if initialEnergy > 0 then
        BattleEnergy.AddEnergy(hero, initialEnergy, "initial_energy", { silent = true })
    end

    BattleActionOrder.RegisterHero(hero, options and options.initialProgress or 0)

    local heroId = GetHeroBattleId(hero)
    if heroId and currentRound > 0 then
        roundParticipants[heroId] = true
    end

    BattleEvent.Publish(BattleVisualEvents.HERO_STATE_CHANGED, BattleVisualEvents.BuildHeroStateChanged(hero))
    return true
end

local function SpawnEnemyReinforcements(reason)
    local flow = battleFlowState
    if not flow or not flow.enemyReserveQueue or #flow.enemyReserveQueue == 0 then
        return false
    end

    local removedDead = BattleFormation.RemoveDeadHeroes and BattleFormation.RemoveDeadHeroes(false) or 0

    local availableSlots = BattleFormation.GetAvailableSlotCount(false)
    if availableSlots <= 0 then
        return false
    end

    local spawnedHeroes = {}
    while availableSlots > 0 and #flow.enemyReserveQueue > 0 do
        local nextHeroData = table.remove(flow.enemyReserveQueue, 1)
        local hero = BattleFormation.ReviveHero(nil, nextHeroData, false, {
            spawnOrder = flow.spawnOrder,
        })
        if hero and RegisterSpawnedHero(hero, {
            initialEnergy = flow.initialEnergy,
            initialProgress = 0,
        }) then
            spawnedHeroes[#spawnedHeroes + 1] = hero
        end
        availableSlots = BattleFormation.GetAvailableSlotCount(false)
    end

    if #spawnedHeroes == 0 then
        return false
    end

    flow.totalSpawned = (flow.totalSpawned or 0) + #spawnedHeroes
    if reason == "periodic" then
        flow.lastPeriodicRefreshRound = currentRound
    elseif reason == "clear" then
        flow.lastClearRefreshRound = currentRound
    end

    local names = {}
    for _, hero in ipairs(spawnedHeroes) do
        names[#names + 1] = hero.name or ("Enemy_" .. tostring(hero.instanceId))
    end

    PublishCombatLog(string.format("敌方增援抵达：%s", table.concat(names, "、")), {
        trigger = reason,
        round = currentRound,
        removedDead = removedDead,
        reserveRemaining = #(flow.enemyReserveQueue or {}),
    })

    local orderList = BattleActionOrder.GetActionOrder and BattleActionOrder.GetActionOrder() or {}
    local heroes = {}
    for _, item in ipairs(orderList) do
        if item and item.hero then
            heroes[#heroes + 1] = item.hero
        end
    end
    BattleEvent.Publish(
        BattleVisualEvents.ACTION_ORDER_CHANGED,
        BattleVisualEvents.BuildActionOrderChanged(heroes)
    )
    return true
end

local function TryRefreshEnemyReserve(trigger)
    local flow = battleFlowState
    if not flow or not flow.enemyReserveQueue or #flow.enemyReserveQueue == 0 then
        return false
    end

    if trigger == "periodic" then
        if flow.refreshTurns <= 0 or currentRound <= 1 or flow.lastPeriodicRefreshRound == currentRound then
            return false
        end
        if ((currentRound - 1) % flow.refreshTurns) ~= 0 then
            return false
        end
        return SpawnEnemyReinforcements("periodic")
    end

    if trigger == "clear" then
        if not flow.refreshOnClear or flow.lastClearRefreshRound == currentRound then
            return false
        end
        if BattleFormation.GetAliveHeroCount(false) > 0 then
            return false
        end
        return SpawnEnemyReinforcements("clear")
    end

    return false
end

local function StartNextCombatRound()
    currentRound = currentRound + 1
    roundParticipants = BuildRoundParticipants()
    roundActed = {}
    refreshBattleRoundBlessings()
end

local function EnsureCombatRound(hero)
    if currentRound <= 0 then
        StartNextCombatRound()
    end

    local heroId = GetHeroBattleId(hero)
    if heroId and not roundParticipants[heroId] then
        roundParticipants[heroId] = true
    end
end

local function MarkHeroActedAndAdvanceRound(hero)
    local heroId = GetHeroBattleId(hero)
    if heroId then
        roundActed[heroId] = true
    end

    for participantId in pairs(roundParticipants) do
        local participant = BattleFormation.FindHeroByInstanceId(participantId)
        local stillNeedsTurn = participant and participant.isAlive and not participant.isDead and not roundActed[participantId]
        if stillNeedsTurn then
            return
        end
    end

    StartNextCombatRound()
end

local function SelectNextRoundHero()
    if currentRound <= 0 then
        StartNextCombatRound()
    end

    local candidates = {}
    for _, hero in ipairs(BattleFormation.GetAllHeroes() or {}) do
        local heroId = GetHeroBattleId(hero)
        if hero and heroId and roundParticipants[heroId] and not roundActed[heroId] and hero.isAlive and not hero.isDead then
            local initiative = BattleActionOrder.GetHeroInitiative and BattleActionOrder.GetHeroInitiative(hero) or { total = 0 }
            candidates[#candidates + 1] = {
                hero = hero,
                initiative = initiative.total or 0,
                id = heroId,
            }
        end
    end

    if #candidates == 0 then
        StartNextCombatRound()
        for _, hero in ipairs(BattleFormation.GetAllHeroes() or {}) do
            local heroId = GetHeroBattleId(hero)
            if hero and heroId and roundParticipants[heroId] and not roundActed[heroId] and hero.isAlive and not hero.isDead then
                local initiative = BattleActionOrder.GetHeroInitiative and BattleActionOrder.GetHeroInitiative(hero) or { total = 0 }
                candidates[#candidates + 1] = {
                    hero = hero,
                    initiative = initiative.total or 0,
                    id = heroId,
                }
            end
        end
    end

    table.sort(candidates, function(a, b)
        if a.initiative ~= b.initiative then
            return a.initiative > b.initiative
        end
        return tostring(a.id) < tostring(b.id)
    end)

    return candidates[1] and candidates[1].hero or nil
end

--- 初始化所有子系统
---@param beginState table 战斗开始状态
local function InitSubsystems(beginState)
    Logger.Log("BattleMain.InitSubsystems - 开始初始化子系统")

    -- 1. 初始化战斗数学模块（随机数生成器）
    if beginState.seedArray then
        BattleMath.Init(beginState.seedArray)
        -- Keep Lua's global RNG deterministic too, since some subsystems still use math.random.
        math.randomseed(tonumber(beginState.seedArray[1]) or 123456789)
    else
        -- 使用默认种子
        BattleMath.Init({123456789, 362436069, 521288629, 88675123})
        math.randomseed(123456789)
    end
    Logger.Debug("  BattleMath 初始化完成")

    -- 2. 初始化事件系统
    BattleEvent.Init()
    Logger.Debug("  BattleEvent 初始化完成")

    SkillTimeline.Reset()
    Logger.Debug("  SkillTimeline 状态重置完成")

    -- 3. 初始化计时器
    BattleTimer.Init()
    Logger.Debug("  BattleTimer 初始化完成")

    -- 4. 初始化阵型系统
    BattleFormation.Init(beginState)
    Logger.Debug("  BattleFormation 初始化完成")

    -- 5. 初始化属性系统（必须在行动顺序系统之前，因为行动顺序需要读取英雄速度）
    BattleAttribute.Init()
    Logger.Debug("  BattleAttribute 初始化完成")

    -- 6. 为所有英雄初始化属性
    local allHeroes = BattleFormation.GetAllHeroes()
    for _, hero in ipairs(allHeroes) do
        if hero then
            BattleAttribute.Init(hero, BuildHeroAttributeMap(hero))
        end
    end
    Logger.Debug("  所有英雄属性初始化完成，共 " .. #allHeroes .. " 名英雄")

    -- 7. 初始化行动顺序系统（在属性初始化之后）
    local teamLeft, teamRight = BattleFormation.GetTeams()
    BattleActionOrder.Init(teamLeft, teamRight)
    Logger.Debug("  BattleActionOrder 初始化完成")

    BattlePassiveSkill.Init()
    Logger.Debug("  BattlePassiveSkill 初始化完成")

    -- 8. 初始化技能系统（为每个英雄初始化技能）
    for _, hero in ipairs(allHeroes) do
        if hero then
            -- 从英雄数据中获取技能配置
            local skillsConfig = hero.skillsConfig or {}
            Logger.Log(string.format("[BattleMain] %s 的 skillsConfig: %d 个技能", 
                tostring(hero.name), #skillsConfig))
            for i, cfg in ipairs(skillsConfig) do
                Logger.Log(string.format("  [%d] skillId=%s, name=%s, type=%s", 
                    i, tostring(cfg.skillId), tostring(cfg.name), tostring(cfg.skillType)))
            end
            -- 初始化技能系统（不添加默认技能，保持原项目逻辑）
            BattleSkill.Init(hero, skillsConfig)
        end
    end
    Logger.Debug("  BattleSkill 初始化完成，共初始化 " .. #allHeroes .. " 名英雄的技能")

    -- 8. 初始化 Buff 系统
    BattleBuff.Init()
    Logger.Debug("  BattleBuff 初始化完成")

    -- 9. 初始化能量系统
    BattleEnergy.Init()
    Logger.Debug("  BattleEnergy 初始化完成")

    -- Seed initial energy for CLI/runtime battles driven by BattleMain.
    -- (Browser runtime seeds energy separately.)
    local initialEnergy = beginState and beginState.initialEnergy
    if initialEnergy == nil then
        initialEnergy = BattleEnergy.GetDefaultInitialEnergy()
    end
    initialEnergy = tonumber(initialEnergy) or 0
    if initialEnergy > 0 then
        for _, hero in ipairs(allHeroes) do
            if hero and not hero.isDead then
                BattleEnergy.AddEnergy(hero, initialEnergy, "initial_energy", { silent = true })
            end
        end
    end

    -- 10. 初始化伤害/治疗系统
    BattleDmgHeal.Init()
    Logger.Debug("  BattleDmgHeal 初始化完成")

    -- 11.5 注册Roguelike被动技能到 BattlePassiveSkill 系统
    -- 被动技能已经在英雄创建时通过 AddPassiveSkill2TriggerTime 注册
    Logger.Debug("  Roguelike被动技能注册完成")

    -- 12. 初始化渲染器
    if beginState.renderer then
        beginState.renderer.Init()
        Logger.Debug("  自定义渲染器初始化完成")
    elseif not beginState.disableDefaultRenderer then
        ConsoleRenderer.Init()
        Logger.Debug("  ConsoleRenderer 初始化完成")
    end

    Logger.Log("BattleMain.InitSubsystems - 所有子系统初始化完成")
end

--- 清理所有子系统
local function FinalizeSubsystems()
    Logger.Log("BattleMain.FinalizeSubsystems - 开始清理子系统")

    ConsoleRenderer.OnFinal()
    BattlePassiveSkill.OnFinal()
    BattleDmgHeal.OnFinal()
    BattleEnergy.OnFinal()
    BattleBuff.OnFinal()
    BattleSkill.OnFinal()
    BattleAttribute.OnFinal()
    BattleActionOrder.OnFinal()
    SkillTimeline.Reset()
    BattleEvent.OnFinal()

    Logger.Log("BattleMain.FinalizeSubsystems - 所有子系统清理完成")
end

--- 检查战斗是否结束
---@return boolean 是否结束
---@return string|nil 获胜方 ("left", "right", "draw")
---@return string|nil 结束原因
local function CheckBattleEnd()
    -- 检查是否超过最大回合数
    local grid = battleBeginState and battleBeginState.battleGrid
    local roundLimit = grid and tonumber(grid.maxRounds) or MAX_BATTLE_ROUNDS
    if currentRound >= roundLimit then
        return true, "draw", "达到最大回合数限制"
    end

    local leftAlive = BattleFormation.GetAliveHeroCount(true)
    local rightAlive = BattleFormation.GetAliveHeroCount(false)
    local flow = battleFlowState
    local reserveRemaining = flow and #(flow.enemyReserveQueue or {}) or 0

    if leftAlive == 0 and rightAlive == 0 and reserveRemaining == 0 and not HasBossInReserve() then
        return true, "draw", "双方同归于尽"
    end

    if flow and flow.loseRule == "all_hero_dead" and leftAlive == 0 then
        return true, "right", "左侧队伍全灭"
    end

    TryRefreshEnemyReserve("clear")
    rightAlive = BattleFormation.GetAliveHeroCount(false)

    if flow then
        -- `boss_dead` is kept as legacy input, but boss battles now use the same
        -- clear-all-enemies rule as other battles.
        if flow.winRule == "boss_dead" or flow.winRule == "reserve_empty_and_board_clear" then
            if rightAlive == 0 and reserveRemaining == 0 then
                return true, "left", "右侧战场已清空且无后备敌人"
            end
            return false, nil, nil
        end
    end

    if leftAlive == 0 and rightAlive == 0 then
        return true, "draw", "双方同归于尽"
    elseif leftAlive == 0 then
        return true, "right", "左侧队伍全灭"
    elseif rightAlive == 0 then
        return true, "left", "右侧队伍全灭"
    end

    return false, nil, nil
end

--- 触发战斗结束
---@param winner string 获胜方
---@param reason string 结束原因
local function TriggerBattleEnd(winner, reason)
    if battleResult.isFinished then
        return
    end

    battleResult.isFinished = true
    battleResult.winner = winner
    battleResult.reason = reason
    currentBattleState = E_BATTLE_STATE.FINI_BATTLE

    Logger.Log(string.format("战斗结束! 获胜方: %s, 原因: %s", winner or "draw", reason))

    -- 调用结束回调
    if onBattleEndCallback then
        onBattleEndCallback(battleResult)
    end

    -- 触发可视化战斗结束事件
    BattleEvent.Publish(BattleVisualEvents.BATTLE_ENDED, {
        eventType = BattleVisualEvents.BATTLE_ENDED,
        winner = winner,
        reason = reason,
    })
    
    -- 触发胜利/失败/平局事件
    if winner == "left" or winner == "right" then
        BattleEvent.Publish(BattleVisualEvents.VICTORY, BattleVisualEvents.BuildBattleResultEvent(
            BattleVisualEvents.VICTORY, winner, {}))
    elseif winner == "draw" then
        BattleEvent.Publish(BattleVisualEvents.DRAW, BattleVisualEvents.BuildBattleResultEvent(
            BattleVisualEvents.DRAW, winner, {}))
    end
end

--- 战斗逻辑 - 开始下一个行动
local function BeginNextAction()
    if currentAction then
        return
    end

    if not isRunning or isPaused then
        return
    end

    TryRefreshEnemyReserve("periodic")

    -- 检查战斗是否已结束
    local isEnd, winner, reason = CheckBattleEnd()
    if isEnd then
        TriggerBattleEnd(winner, reason)
        return
    end

    local hero = SelectNextRoundHero()

    if hero then
        Logger.Log(string.format("[行动] 英雄 %s 开始行动", hero.name or "Unknown"))

        -- 触发回合开始事件
        BattleEvent.Publish(BattleVisualEvents.TURN_STARTED, BattleVisualEvents.BuildTurnEvent(
            BattleVisualEvents.TURN_STARTED, currentRound, hero))

        currentAction = {
            hero = hero,
            waitingForTimeline = false,
            completed = false,
        }

        local isPending = BattleMain.ExecuteHeroAction(hero, currentAction)
        if not isPending then
            BattleMain.CompleteHeroAction(currentAction)
        end
    end
end

-- ==================== 公共接口 ====================

--- 启动战斗
---@param beginState table 战斗开始状态，包含 teamLeft, teamRight, seedArray 等
---@param onBattleEnd function 战斗结束回调函数 (result)
function BattleMain.Start(beginState, onBattleEnd)
    local function runStage(name, fn)
        local ok, result = pcall(fn)
        if not ok then
            error("BattleMain.Start stage '" .. tostring(name) .. "' failed [type=" .. type(result) .. "] " .. tostring(result))
        end
        return result
    end

    Logger.Log("============================================")
    Logger.Log("BattleMain.Start - 战斗开始")
    Logger.Log("============================================")

    -- 重置状态
    runStage("reset_state", function()
        ResetState()
    end)

    -- 保存参数
    battleBeginState = beginState or {}
    onBattleEndCallback = onBattleEnd
    battleFlowState = NormalizeBattleFlowState(battleBeginState)

    -- 初始化所有子系统
    runStage("init_subsystems", function()
        InitSubsystems(battleBeginState)
    end)

    -- 设置战斗状态
    runStage("set_running_state", function()
        currentBattleState = E_BATTLE_STATE.IN_BATTLE
        isRunning = true
        lastUpdateTime = SafeClock()
    end)

    -- 触发可视化战斗开始事件
    runStage("publish_visual_battle_started", function()
        BattleEvent.Publish(BattleVisualEvents.BATTLE_STARTED, {
            eventType = BattleVisualEvents.BATTLE_STARTED,
            teamLeft = beginState.teamLeft,
            teamRight = beginState.teamRight,
        })
    end)

    runStage("run_passives_on_battle_begin", function()
        BattlePassiveSkill.RunSkillOnBattleBegin()
    end)

    Logger.Log("BattleMain.Start - 战斗初始化完成，进入战斗状态")
end

--- 选择可用技能（玩家侧 limited 技能由外部指令触发；AI 按优先级和目标价值自动选技）
---@param hero table 英雄对象
---@return table|nil skill
---@return table|nil previewTargets
local function SelectAvailableSkill(hero)
    -- 优先使用 skillsConfig（包含完整的技能配置信息）
    local skillsConfig = hero.skillsConfig
    if not skillsConfig or #skillsConfig == 0 then
        -- 回退到旧的 skills 格式
        if not hero.skills or #hero.skills == 0 then
            return nil
        end
        -- 将旧的格式转换为技能对象格式
        -- skills 可能是 {skillId, level} 对象数组，也可能是数字数组
        skillsConfig = {}
        for _, skillData in ipairs(hero.skills) do
            local skillId, skillType, skillName, skillCost
            if type(skillData) == "table" then
                -- 新格式: {skillId = xxx, level = yyy}
                skillId = skillData.skillId
                skillType = E_SKILL_TYPE_NORMAL
                local runtimeSkill = require("config.tables.skill_runtime").Get(skillId)
                skillName = (runtimeSkill and runtimeSkill.name) or ("Skill_" .. tostring(skillId))
                skillCost = 0
            else
                -- 旧格式: 数字ID
                skillId = skillData
                skillType = E_SKILL_TYPE_NORMAL
                local runtimeSkill = require("config.tables.skill_runtime").Get(skillId)
                skillName = (runtimeSkill and runtimeSkill.name) or ("Skill_" .. tostring(skillId))
                skillCost = 0
            end
            table.insert(skillsConfig, {
                skillId = skillId,
                skillType = skillType,
                name = skillName,
                skillCost = skillCost
            })
        end
    end
    
    -- 从 hero.skillData.skillInstances 中获取实际可用的技能
    local availableSkills = hero.skillData and hero.skillData.skillInstances or {}
    local orderedSkills = BuildOrderedAvailableSkills(hero, availableSkills)
    PublishEnemyActionTrace("enemy_select_skill_begin", hero, {
        skillCount = #orderedSkills,
    })

    local heroId = GetHeroBattleId(hero)
    local queuedUltimate = heroId and queuedUltimateByHero[tostring(heroId)]
    if hero and hero.isLeft and queuedUltimate then
        local queuedCandidate = PickBestSkillCandidate(hero, orderedSkills, E_SKILL_TYPE_LIMITED, {
            requireLimitedGate = false,
        })
        if queuedCandidate then
            queuedUltimateByHero[tostring(heroId)] = nil
            Logger.Log(string.format("[SelectAvailableSkill] %s 使用已排队限次数技能: %s (score=%d)",
                hero.name or "Unknown",
                queuedCandidate.skill.name or tostring(queuedCandidate.skillId),
                queuedCandidate.score))
            return queuedCandidate.skill, queuedCandidate.previewTargets
        end
    end

    -- 左右两侧自动战斗都允许按 AI 门槛自动施放 LIMITED；
    -- 左侧若手动勾了大招，则仍优先消费排队结果。
    if hero then
        local limitedCandidate = PickBestSkillCandidate(hero, orderedSkills, E_SKILL_TYPE_LIMITED, {
            requireLimitedGate = true,
            requireAiConfig = hero.isLeft == true,
        })
        if limitedCandidate then
            Logger.Log(string.format("[SelectAvailableSkill] %s 自动选择限次数技能: %s (score=%d)",
                hero.name or "Unknown",
                limitedCandidate.skill.name or tostring(limitedCandidate.skillId),
                limitedCandidate.score))
            PublishEnemyActionTrace("enemy_select_skill_pick", hero, {
                reason = "limited",
                skillId = limitedCandidate.skillId,
                skillName = limitedCandidate.skill.name,
                skillType = limitedCandidate.skill.skillType,
                cooldown = BattleSkill.GetSkillCurCoolDown(hero, limitedCandidate.skillId),
                score = limitedCandidate.score,
                targetCount = #limitedCandidate.previewTargets,
            })
            return limitedCandidate.skill, limitedCandidate.previewTargets
        end
    end
    
    -- 如果没有可用的限次数技能，检查主动技能（不耗能量，有CD冷却）
    local activeCandidate = PickBestSkillCandidate(hero, orderedSkills, E_SKILL_TYPE_ACTIVE, {})
    if activeCandidate then
        Logger.Log(string.format("[SelectAvailableSkill] %s 选择主动技能: %s (score=%d, targets=%d)",
            hero.name or "Unknown",
            activeCandidate.skill.name or tostring(activeCandidate.skillId),
            activeCandidate.score,
            #activeCandidate.previewTargets))
        PublishEnemyActionTrace("enemy_select_skill_pick", hero, {
            reason = "active",
            skillId = activeCandidate.skillId,
            skillName = activeCandidate.skill.name,
            skillType = activeCandidate.skill.skillType,
            cooldown = BattleSkill.GetSkillCurCoolDown(hero, activeCandidate.skillId),
            score = activeCandidate.score,
            targetCount = #activeCandidate.previewTargets,
        })
        return activeCandidate.skill, activeCandidate.previewTargets
    end
    
    -- 如果没有可用的高优先级技能，使用普通攻击
    local normalCandidate = PickBestSkillCandidate(hero, orderedSkills, E_SKILL_TYPE_NORMAL, {})
    if normalCandidate then
        PublishEnemyActionTrace("enemy_select_skill_pick", hero, {
            reason = "normal",
            skillId = normalCandidate.skillId,
            skillName = normalCandidate.skill.name,
            skillType = normalCandidate.skill.skillType,
            score = normalCandidate.score,
            targetCount = #normalCandidate.previewTargets,
        })
        return normalCandidate.skill, normalCandidate.previewTargets
    end
    
    -- 默认返回第一个可用技能
    for _, entry in ipairs(orderedSkills) do
        local skill = entry.skill
        local candidate = skill and BuildSkillCandidate(hero, skill, {}) or nil
        if candidate then
            PublishEnemyActionTrace("enemy_select_skill_pick", hero, {
                reason = "fallback",
                skillId = skill.skillId,
                skillName = skill.name,
                skillType = skill.skillType,
            })
            return candidate.skill, candidate.previewTargets
        end
    end

    PublishEnemyActionTrace("enemy_select_skill_none", hero, {})
    return nil
end

--- 执行英雄行动
---@param hero table 英雄对象
local function FinalizeHeroTurn(hero)
    if not hero or not hero.isAlive then
        return
    end

    -- 回合结束增加能量
    BattleEnergy.OnActionEnd(hero)

    -- 减少技能冷却
    BattleSkill.ReduceCoolDown(hero, 1)

    -- 更新 Buff 持续时间
    local BattleBuff = require("modules.battle_buff")
    BattleBuff.OnRoundEnd(hero)
end

local function StartSelectedHeroSkill(hero, actionState, skill, previewTargets, followUp)
    if skill and skill.skillId then
        previewTargets = previewTargets or {}
        local primaryTarget = previewTargets[1]
        local targetId = primaryTarget and (primaryTarget.instanceId or primaryTarget.id) or nil
        PublishEnemyActionTrace("enemy_execute_target", hero, {
            skillId = skill.skillId,
            skillName = skill.name,
            targetId = targetId,
            targetCount = #previewTargets,
        })
        Logger.Log(string.format("[DBG enemy-target-preview] actor=%s actorId=%s isLeft=%s targetId=%s targetCount=%d",
            tostring(hero.name), tostring(hero.instanceId), tostring(hero.isLeft), tostring(targetId), #previewTargets))
        if not primaryTarget then
            PublishEnemyActionTrace("enemy_execute_no_target", hero, {
                skillId = skill.skillId,
                skillName = skill.name,
            })
            return false
        end

        PublishEnemyActionTrace("enemy_execute_target_resolved", hero, {
            skillId = skill.skillId,
            skillName = skill.name,
            targetId = targetId,
            targetName = primaryTarget.name,
            targetIsLeft = primaryTarget.isLeft,
            targetHp = primaryTarget.hp,
            targetCount = #previewTargets,
        })
        Logger.Log(string.format("[行动]   %s 对 %s 使用技能 [%s] (previewTargets=%d)",
            hero.name or "Unknown",
            primaryTarget.name or "Unknown",
            skill.name or tostring(skill.skillId),
            #previewTargets))

        local featSecondAttack = not followUp and actionState and BattleGrid.Position(hero)
            and skill.skillType == E_SKILL_TYPE_NORMAL and BattleSkill.GetGridBasicAttackCount(hero) > 1
        if featSecondAttack then
            actionState.gridBasicAttackSkill = skill
            actionState.gridBasicAttackTarget = primaryTarget
        end
        if actionState then actionState.completed = false end
        -- 执行技能，目标交还给技能系统按 targetsSelections 决定
        local started = BattleSkill.StartSkillCastInSeq(hero, nil, skill.skillId, function(success, result)
            if actionState then
                actionState.timelineSucceeded = success
                actionState.timelineResult = result
                actionState.completed = true
            end
        end, {
            resolvedTargets = previewTargets,
            gridFeatSecondAttack = featSecondAttack == true,
            basicAttackIsFollowUp = followUp == true,
        })
        PublishEnemyActionTrace("enemy_execute_start_skill", hero, {
            skillId = skill.skillId,
            skillName = skill.name,
            targetId = targetId,
            targetName = primaryTarget.name,
            targetCount = #previewTargets,
            started = started,
        })
        if started then
            if actionState then
                actionState.waitingForTimeline = true
            end
            return true
        end
        PublishEnemyActionTrace("enemy_execute_start_failed", hero, {
            skillId = skill.skillId,
            skillName = skill.name,
            targetId = targetId,
            targetName = primaryTarget.name,
            targetCount = #previewTargets,
        })
    end

    return false
end

local function ContinueGridBasicAttack(actionState)
    if not actionState.gridBasicAttackSkill or actionState.gridBasicAttackFollowUp or not actionState.timelineSucceeded then
        return false
    end
    local hero, skill = actionState.hero, actionState.gridBasicAttackSkill
    if not hero.isAlive or hero.isDead then return false end

    local target = actionState.gridBasicAttackTarget
    if not BattleSkill.CanBasicAttackTarget(hero, target, skill) then
        target = BattleSkill.SelectTarget(hero, skill)[1]
    end
    if not target then return false end

    actionState.gridBasicAttackFollowUp = true
    return StartSelectedHeroSkill(hero, actionState, skill, { target }, true)
end

function BattleMain.ExecuteHeroAction(hero, actionState)
    if not hero or not hero.isAlive then
        return false
    end

    -- 触发回合开始被动技能
    BattlePassiveSkill.RunSkillOnSelfTurnBegin(hero)
    if not BattleSkill.ProcessTurnStartStatus(hero) then
        return false
    end

    BattleGrid.BeginTurn(hero, BattleSkill.GetGridMovementBudget(hero))
    local pendingCast = hero.__pendingCast
    if pendingCast and (tonumber(pendingCast.remainTurns) or 0) <= 0 then
        local resolvedTargets = {}
        if type(pendingCast.targetIds) == "table" and #pendingCast.targetIds > 0 then
            for _, targetId in ipairs(pendingCast.targetIds) do
                local resolvedTarget = BattleFormation.FindHeroByInstanceId(targetId)
                if resolvedTarget and not resolvedTarget.isDead and resolvedTarget.isAlive and (tonumber(resolvedTarget.hp) or 0) > 0 then
                    resolvedTargets[#resolvedTargets + 1] = resolvedTarget
                end
            end
        end
        local target = resolvedTargets[1]
        if not target and pendingCast.targetId then
            target = BattleFormation.FindHeroByInstanceId(pendingCast.targetId)
            if target and not target.isDead and target.isAlive and (tonumber(target.hp) or 0) > 0 then
                resolvedTargets[1] = target
            else
                target = nil
            end
        end

        hero.__pendingCast = nil
        hero.__releasingPendingCastSkillId = pendingCast.skillId
        BattleEvent.Publish(BattleVisualEvents.HERO_STATE_CHANGED, BattleVisualEvents.BuildHeroStateChanged(hero))
        PublishEnemyActionTrace("enemy_release_pending_cast", hero, {
            skillId = pendingCast.skillId,
            skillName = pendingCast.skillName,
            targetId = target and (target.instanceId or target.id) or pendingCast.targetId,
            targetName = target and target.name or nil,
        })

        local started = BattleSkill.StartSkillCastInSeq(hero, target, pendingCast.skillId, function(success, result)
            hero.__releasingPendingCastSkillId = nil
            if actionState then
                actionState.timelineSucceeded = success
                actionState.timelineResult = result
                actionState.completed = true
            end
        end, {
            ignoreChant = true,
            resolvedTargets = resolvedTargets,
        })
        PublishEnemyActionTrace("enemy_release_pending_cast_started", hero, {
            skillId = pendingCast.skillId,
            skillName = pendingCast.skillName,
            started = started,
        })
        if started then
            if actionState then
                actionState.waitingForTimeline = true
            end
            return true
        end
        PublishEnemyActionTrace("enemy_release_pending_cast_failed", hero, {
            skillId = pendingCast.skillId,
            skillName = pendingCast.skillName,
        })
        hero.__releasingPendingCastSkillId = nil
        return false
    end

    if pendingCast then
        PublishEnemyActionTrace("enemy_skip_due_to_pending_cast", hero, {
            skillId = pendingCast.skillId,
            skillName = pendingCast.skillName,
            remainTurns = pendingCast.remainTurns,
        })
        return false
    end

    -- 智能选择可用技能
    local skill, previewTargets = SelectAvailableSkill(hero)
    if not skill then
        local movement = BattleSkill.MoveIntoBasicAttackRange(hero)
        if movement then
            movement.heroId = hero.instanceId
            movement.heroName = hero.name
            BattleEvent.Publish("GridUnitMoved", movement)
            if actionState then
                actionState.moveRemainingMs = 160 + #movement.path * 80
                return true
            end
            skill, previewTargets = SelectAvailableSkill(hero)
        else
            Logger.LogWarning(string.format("[ExecuteHeroAction] %s 没有可用技能，跳过行动", hero.name or "Unknown"))
            PublishEnemyActionTrace("enemy_execute_no_skill", hero, {})
        end
    end

    return StartSelectedHeroSkill(hero, actionState, skill, previewTargets)
end

function BattleMain.CompleteHeroAction(actionState)
    if not actionState or not actionState.hero then
        currentAction = nil
        return
    end

    local hero = actionState.hero
    if actionState.gridBasicAttackSkill then
        require("skills.build_passive_common").ClearPendingBasicAttackModifiers(hero)
    end
    BattlePassiveSkill.RunSkillOnSelfTurnEnd(hero)
    FinalizeHeroTurn(hero)
    BattleGrid.EndTurn(hero)

    BattleActionOrder.OnHeroActionFinish(hero)

    BattleEvent.Publish(BattleVisualEvents.TURN_ENDED, BattleVisualEvents.BuildTurnEvent(
        BattleVisualEvents.TURN_ENDED, currentRound, hero))
    MarkHeroActedAndAdvanceRound(hero)

    Logger.Log(string.format("[行动] 英雄 %s 行动结束", hero.name or "Unknown"))
    actionPostGapRemainingMs = math.max(0, tonumber(BattleRhythmConfig.postGapMs) or 0)
    currentAction = nil
end

--- 更新战斗（每帧调用）
function BattleMain.Update(deltaMs)
    if not isRunning then
        return
    end

    -- 检查是否需要更新（基于 updateInterval）
    local currentTime = SafeClock()
    local timeDiff = currentTime - lastUpdateTime
    
    if timeDiff < updateInterval then
        return
    end
    lastUpdateTime = currentTime

    -- 更新计时器
    BattleTimer.Update()

    if SkillTimeline.IsRunning() then
        SkillTimeline.Update(deltaMs)
        if SkillTimeline.IsRunning() then
            return
        end
    end

    -- 如果战斗已结束，不再执行逻辑
    if battleResult.isFinished then
        return
    end

    -- 如果未暂停，执行战斗逻辑
    if not isPaused then
        if currentAction then
            if currentAction.moveRemainingMs then
                currentAction.moveRemainingMs = currentAction.moveRemainingMs - math.max(0, deltaMs or 0)
                if currentAction.moveRemainingMs <= 0 then
                    local hero = currentAction.hero
                    currentAction.moveRemainingMs = nil
                    local skill, targets = SelectAvailableSkill(hero)
                    if not StartSelectedHeroSkill(hero, currentAction, skill, targets) then
                        BattleMain.CompleteHeroAction(currentAction)
                    end
                end
            elseif currentAction.waitingForTimeline and not SkillTimeline.IsRunning() and currentAction.completed then
                if not ContinueGridBasicAttack(currentAction) then
                    BattleMain.CompleteHeroAction(currentAction)
                end
            end
            return
        end
        if actionPostGapRemainingMs > 0 then
            actionPostGapRemainingMs = math.max(0, actionPostGapRemainingMs - math.max(0, deltaMs or 0))
            return
        end
        BeginNextAction()
    end
end

--- 暂停战斗
function BattleMain.Pause()
    if not isRunning then
        Logger.LogWarning("BattleMain.Pause - 战斗未在运行")
        return
    end

    if isPaused then
        Logger.LogWarning("BattleMain.Pause - 战斗已经处于暂停状态")
        return
    end

    isPaused = true
    Logger.Log("BattleMain.Pause - 战斗已暂停")
    BattleEvent.Publish("BattlePause")
end

--- 恢复战斗
function BattleMain.Resume()
    if not isRunning then
        Logger.LogWarning("BattleMain.Resume - 战斗未在运行")
        return
    end

    if not isPaused then
        Logger.LogWarning("BattleMain.Resume - 战斗未处于暂停状态")
        return
    end

    isPaused = false
    lastUpdateTime = SafeClock()  -- 重置时间戳，防止瞬间大量更新
    Logger.Log("BattleMain.Resume - 战斗已恢复")
    BattleEvent.Publish("BattleResume")
end

--- 退出战斗
function BattleMain.Quit()
    if not isRunning then
        Logger.LogWarning("BattleMain.Quit - 战斗未在运行")
        return
    end

    Logger.Log("BattleMain.Quit - 正在退出战斗")

    -- 触发战斗结束（无获胜方）
    TriggerBattleEnd(nil, "主动退出")

    -- 清理子系统
    FinalizeSubsystems()

    -- 重置状态
    ResetState()

    Logger.Log("BattleMain.Quit - 战斗已退出")
end

--- 检查战斗是否正在运行
---@return boolean 是否正在运行
function BattleMain.IsRunning()
    return isRunning
end

--- 检查战斗是否暂停
---@return boolean 是否暂停
function BattleMain.IsPaused()
    return isPaused
end

--- 设置更新间隔
---@param interval number 更新间隔（秒），设置为0表示无间隔
function BattleMain.SetUpdateInterval(interval)
    if type(interval) ~= "number" or interval < 0 then
        Logger.LogError("BattleMain.SetUpdateInterval - interval 必须是大于等于 0 的数字")
        return
    end

    updateInterval = interval
    Logger.Log(string.format("BattleMain.SetUpdateInterval - 更新间隔设置为 %.3f 秒", interval))
end

--- 获取更新间隔
---@return number 更新间隔（秒）
function BattleMain.GetUpdateInterval()
    return updateInterval
end

--- 获取当前战斗状态
---@return number 战斗状态 (E_BATTLE_STATE)
function BattleMain.GetBattleState()
    return currentBattleState
end

--- 获取当前回合数
---@return number 当前回合数
function BattleMain.GetCurrentRound()
    return currentRound
end

function BattleMain.AdvanceCardBattleRound()
    StartNextCombatRound()
    TryRefreshEnemyReserve("periodic")
    TryRefreshEnemyReserve("clear")
    return currentRound
end

function BattleMain.GetActiveHeroInstanceId()
    if currentAction and currentAction.hero then
        return currentAction.hero.instanceId or currentAction.hero.id
    end
    return SkillTimeline.GetActiveHeroId()
end

function BattleMain.QueueUltimate(heroId)
    if heroId == nil then
        return false
    end
    queuedUltimateByHero[tostring(heroId)] = true
    return true
end

function BattleMain.HasQueuedUltimate(heroId)
    if heroId == nil then
        return false
    end
    return queuedUltimateByHero[tostring(heroId)] == true
end

function BattleMain.GetQueuedUltimateCount()
    local count = 0
    for _ in pairs(queuedUltimateByHero) do
        count = count + 1
    end
    return count
end

-- Browser/runtime command gate:
-- accept manual/auto commands only when battle is idle and not in post-gap.
function BattleMain.CanAcceptExternalCommand()
    if not isRunning or isPaused then
        return false
    end
    if battleResult and battleResult.isFinished then
        return false
    end
    if currentAction then
        return false
    end
    if SkillTimeline.IsRunning() then
        return false
    end
    return (tonumber(actionPostGapRemainingMs) or 0) <= 0
end

function BattleMain.EvaluateBattleEnd()
    local isEnd, winner, reason = CheckBattleEnd()
    if isEnd then
        TriggerBattleEnd(winner, reason)
    end
    return battleResult
end

--- 获取战斗结果
---@return table 战斗结果 {winner, isFinished, reason}
function BattleMain.GetBattleResult()
    return battleResult
end

--- 获取战斗开始状态
---@return table 战斗开始状态
function BattleMain.GetBeginState()
    return battleBeginState
end

function BattleMain.GetBattleFlowState()
    local flow = battleFlowState or {}
    return {
        reserveRemaining = #(flow.enemyReserveQueue or {}),
        refreshTurns = tonumber(flow.refreshTurns) or 0,
        refreshOnClear = flow.refreshOnClear == true,
        winRule = flow.winRule or "reserve_empty_and_board_clear",
        loseRule = flow.loseRule or "all_hero_dead",
        bossId = flow.bossId,
        spawnOrder = flow.spawnOrder or "back_first_then_front",
        totalSpawned = tonumber(flow.totalSpawned) or 0,
    }
end

function BattleMain.DebugSelectAvailableSkill(hero)
    return SelectAvailableSkill(hero)
end

return BattleMain
