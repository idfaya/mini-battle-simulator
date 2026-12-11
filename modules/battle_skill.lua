---
--- Battle Skill Module
--- 管理九流派技能、冷却和技能释放
---
--- 文件职责分区（2026-04-27 规整；多个分区已拆到独立子模块）：
---
---   [1] 初始化 & 缓存         (行 ~55..75)      InitModule / skillConfigCache / skillLuaCache
---   [2] 伤害/治疗结算         (行 ~170..440)    GetPhysicalDamageDice / GetSpellDamageDice
---                                               ApplyUnifiedDamageScale / ResolveScaledDamage
---                                               CalculateHealDice / OnDamagedInterrupt
---   [3] 专注状态（**本文件仅保留转发**，实现见）：
---          → skills/battle_skill_concentration.lua
---             IsConcentrationBuff / SetConcentration / ClearConcentration
---   [4] 技能实例生命周期       (行 ~500..1050)   Init / CreateSkillInstance / MergeSkillConfig
---                                               GetSkillCurCoolDown / ReduceCoolDown
---                                               CastSmallSkill / StartSkillCastInSeq / CastSkillInSeq
---   [5] 默认攻击                (行 ~1050..1310)  ExecuteDefaultAttackWithPassive
---   [6] Buff 挂载 & 条件       (行 ~1310..1710)  ApplyBuffFromSkill / LoadBuffConfig
---                                               CheckSkillCondition / CheckSingleCondition
---   [7] 目标选择               (行 ~1710..1990)  SelectTarget / ExpandAreaTargets / GetChainTargets
---                                               SelectEnemyTargets / SelectAllyTargets / SelectAllTargets
---   [8] 技能配置加载/查询       (行 ~1990..2140)  GetSkillConfig / LoadSkillConfigFromFile / LoadSkillLua
---                                               TriggerSkillCastEvent / GetHeroSkills / GetSkillsByType
---   [9] 额外效果（Combo）       (行 ~2140..2270) ProcessComboEffect / GetPassiveAdjustedChance
---   [10] 辅助选择 & 状态施加（**本文件仅保留转发**，实现见）：
---          → skills/battle_skill_target_helper.lua
---             SelectLowestHpEnemy / SelectLowestHpAlly
---             SelectRandomAliveEnemies / SelectAllAliveTargets / IsAlly
---          → skills/battle_skill_status.lua
---             ApplyPoison / ProcessInfectEffect / ApplyBurn / ApplyFreeze
---          SelectMultiTargets 仍在本文件（依赖 SelectTarget 上下文）。
---   [11] 复活 & 回合起始钩子（**本文件仅保留转发**，实现见）：
---          → skills/battle_skill_turn_hooks.lua
---             ReviveLatestDeadAlly / ProcessTurnStartStatus
---

-- 确保枚举已加载
if not E_CAST_TARGET then
    require("core.battle_enum")
end

local Logger = require("utils.logger")
local SkillConfig = require("config.tables.skills")
local PassiveDefs = require("config.tables.passives")
local BattleEvent = require("core.battle_event")
local BattleVisualEvents = require("ui.battle_visual_events")
local ClassRoleConfig = require("config.tables.classes")
local BattleRhythmConfig = require("config.battle_rhythm_config")
local ClassRhythmConfig = require("config.tables.classes")
local ClassWeaponConfig = require("config.tables.classes")
local Ability5e = require("modules.ability_5e")
local FeatModHelper = require("skills.feat_mod_helper")

---@class BattleSkill
local BattleSkill = {}

local CLERIC_BASIC_HEAL_HP_RATIO = 0.75
local CLERIC_BASIC_HEAL_MISSING_RATIO = 0.20

-- 提前注册到 package.loaded，防止子模块 require("modules.battle_skill") 时拿到 nil。
-- 子模块对 BattleSkill 仅懒调用其方法，此时加载完成即可获得完整表。
package.loaded["modules.battle_skill"] = BattleSkill

-- 拆分后的子模块（2026-04-27，位于 skills/ 目录）：状态施加 + 辅助目标选择 + 专注 + 回合钩子。
local BattleSkillTargetHelper = require("skills.battle_skill_target_helper")
local BattleSkillStatus = require("skills.battle_skill_status")
local BattleSkillConcentration = require("skills.battle_skill_concentration")
local BattleSkillTurnHooks = require("skills.battle_skill_turn_hooks")

-- 技能配置缓存
BattleSkill.skillConfigCache = {}

-- 技能Lua脚本缓存
BattleSkill.skillLuaCache = {}

-- 技能实例计数器（用于生成唯一技能实例ID）
BattleSkill.skillInstanceIdCounter = 0

local InferTargetsSelections

local SkillRuntimeConfig = require("config.tables.skill_runtime")

local function resolveSkillDisplayName(skillId, mergedConfig)
    local runtimeEntry = SkillRuntimeConfig.Get(skillId)
    if runtimeEntry and runtimeEntry.name and runtimeEntry.name ~= "" then
        return runtimeEntry.name
    end
    if mergedConfig and mergedConfig.name and mergedConfig.name ~= "" then
        return mergedConfig.name
    end
    local legacyConfig = SkillConfig.GetSkillConfig(skillId)
    if legacyConfig and legacyConfig.name and legacyConfig.name ~= "" then
        return legacyConfig.name
    end
    return "Skill_" .. tostring(skillId)
end

local SPECIAL_EFFECT_TAGS = {
    [80002005] = "activate_guard_stance",
}

-- 是否已初始化
local isInitialized = false

--- 初始化技能模块
function BattleSkill.InitModule()
    if isInitialized then
        return
    end
    SkillConfig.Init()
    isInitialized = true
    Logger.Log("[BattleSkill] 模块初始化完成 (九流派单轨)")
end

--- 生成唯一技能实例ID
---@return number 技能实例ID
local function GenerateSkillInstanceId()
    BattleSkill.skillInstanceIdCounter = BattleSkill.skillInstanceIdCounter + 1
    return BattleSkill.skillInstanceIdCounter
end

local function InferSpecialEffectTag(skillId, skillCfg, mergedConfig)
    if mergedConfig and mergedConfig.specialEffectTag then
        return mergedConfig.specialEffectTag
    end
    return SPECIAL_EFFECT_TAGS[skillId]
        or (skillCfg and skillCfg.SpecialEffectTag)
        or nil
end

-- ---------------------------------------------------------------------------
-- 5e-style unified dice helpers
-- ---------------------------------------------------------------------------

local function IsSpellClass(hero)
    local classId = tonumber(hero and (hero.class or hero.Class)) or 0
    return not ClassRoleConfig.IsMelee(classId)
end

local function GetClassId(unit)
    return tonumber(unit and (unit.class or unit.Class)) or 0
end

local function ApplyClassDiceScalar(hero, rawDamage, isSpell)
    local classId = GetClassId(hero)
    local scalars = isSpell and ClassRhythmConfig.spellDiceScalarByClass or ClassRhythmConfig.physicalDiceScalarByClass
    local scalar = scalars and tonumber(scalars[classId]) or 1
    local value = math.max(0, math.floor(tonumber(rawDamage) or 0))
    if value <= 0 or scalar == 1 then
        return value
    end
    return math.max(0, math.floor(value * scalar))
end

local function ResolveSkillCooldown(...)
    for i = 1, select("#", ...) do
        local rawValue = select(i, ...)
        local value = tonumber(rawValue) or 0
        if value > 0 then
            return value
        end
    end
    return 0
end

local function ApplyClassHealScalar(healer, rawHeal)
    local classId = GetClassId(healer)
    local scalar = tonumber(ClassRhythmConfig.healScalarByClass and ClassRhythmConfig.healScalarByClass[classId]) or 1
    local value = math.max(0, math.floor(tonumber(rawHeal) or 0))
    if value <= 0 or scalar == 1 then
        return value
    end
    return math.max(0, math.floor(value * scalar))
end

local function GetPhysicalDamageAbilityMod(hero)
    if not hero then
        return 0
    end
    local classId = GetClassId(hero)
    return Ability5e.GetPhysicalDamageAbilityMod(classId, {
        str = tonumber(hero.strMod) or 0,
        dex = tonumber(hero.dexMod) or 0,
        con = tonumber(hero.conMod) or 0,
        int = tonumber(hero.intMod) or 0,
        wis = tonumber(hero.wisMod) or 0,
        cha = tonumber(hero.chaMod) or 0,
    })
end

local function ApplyPhysicalAbilityMod(hero, rawDamage, meta, opts)
    if not hero then
        return math.max(0, math.floor(tonumber(rawDamage) or 0))
    end
    if meta and meta.kind ~= "physical" then
        return math.max(0, math.floor(tonumber(rawDamage) or 0))
    end
    if opts and opts.noAbilityMod == true then
        return math.max(0, math.floor(tonumber(rawDamage) or 0))
    end
    local base = math.max(0, math.floor(tonumber(rawDamage) or 0))
    local abilityMod = GetPhysicalDamageAbilityMod(hero)
    return math.max(0, base + abilityMod)
end

local function ApplyWeaponDamageBonus(attacker, rawDamage, meta)
    local value = math.max(0, math.floor(tonumber(rawDamage) or 0))
    if value <= 0 then
        return value
    end
    if meta and meta.kind ~= "physical" then
        return value
    end
    local bonus = math.max(0, math.floor(tonumber(attacker and attacker.weaponDamageBonus) or 0))
    if bonus <= 0 then
        return value
    end
    return math.max(0, value + bonus)
end

local function JoinDiceParts(a, b)
    a = tostring(a or ""):gsub("^%s+", ""):gsub("%s+$", "")
    b = tostring(b or ""):gsub("^%s+", ""):gsub("%s+$", "")
    if a == "" then return b end
    if b == "" then return a end
    -- Dice.Roll supports multi-part with ';'
    return a .. ";" .. b
end

local function GetTargetConditionState(attacker, defender)
    local BattleBuff = require("modules.battle_buff")
    local okRanger, RangerBuildPassives = pcall(require, "skills.ranger_build_passives")
    return {
        burning = defender and BattleBuff.GetBuff(defender, 870001) ~= nil or false,
        slowed = defender and BattleBuff.GetBuff(defender, 880001) ~= nil or false,
        frosted = defender and BattleBuff.GetBuff(defender, 880001) ~= nil or false,
        frozen = defender and BattleBuff.GetBuff(defender, 880002) ~= nil or false,
        stunned = defender and BattleBuff.GetBuff(defender, 880003) ~= nil or false,
        hunterMarked = okRanger and RangerBuildPassives and RangerBuildPassives.IsTargetMarkedBy
            and RangerBuildPassives.IsTargetMarkedBy(attacker, defender) == true or false,
    }
end

local function GetVsMarkBonusDice(attacker, skillId)
    local buildState = attacker and attacker.buildState
    local classMods = buildState and buildState.classMods
    local fromClass = classMods and classMods.vsMarkBonusDice
    if type(fromClass) == "string" and fromClass ~= "" then
        return fromClass
    end
    local fromSkill = FeatModHelper.GetSkillMod(attacker, skillId, "vsMarkBonusDice", nil)
    if type(fromSkill) == "string" and fromSkill ~= "" then
        return fromSkill
    end
    local SkillRuntimeConfig = require("config.tables.skill_runtime")
    local basicId = SkillRuntimeConfig.Ids and SkillRuntimeConfig.Ids.ranger_basic_attack
    if basicId and tonumber(skillId) ~= tonumber(basicId) then
        local fromBasic = FeatModHelper.GetSkillMod(attacker, basicId, "vsMarkBonusDice", nil)
        if type(fromBasic) == "string" and fromBasic ~= "" then
            return fromBasic
        end
    end
    return nil
end

local function GetConditionalHitBonusForTarget(attacker, defender, skillId)
    local state = GetTargetConditionState(attacker, defender)
    local bonus = 0
    if state.slowed or state.frozen then
        bonus = bonus + math.floor(tonumber(FeatModHelper.GetSkillMod(attacker, skillId, "vsFrostBonusHit", 0)) or 0)
    end
    if state.hunterMarked then
        bonus = bonus + math.floor(tonumber(FeatModHelper.GetSkillMod(attacker, skillId, "vsMarkBonusHit", 0)) or 0)
    end
    return bonus
end

local function AppendConditionalDamageDiceForTarget(attacker, defender, skillId, diceExpr)
    local state = GetTargetConditionState(attacker, defender)
    local extra = ""
    if state.burning then
        local bonus = FeatModHelper.GetSkillMod(attacker, skillId, "vsBurningBonusDice", nil)
        if type(bonus) == "string" and bonus ~= "" then
            extra = JoinDiceParts(extra, bonus)
        end
    end
    if state.slowed or state.frozen then
        local bonus = FeatModHelper.GetSkillMod(attacker, skillId, "vsFrostBonusDice", nil)
        if type(bonus) == "string" and bonus ~= "" then
            extra = JoinDiceParts(extra, bonus)
        end
    end
    if state.frozen then
        local bonus = FeatModHelper.GetSkillMod(attacker, skillId, "vsFrozenBonusDice", nil)
        if type(bonus) == "string" and bonus ~= "" then
            extra = JoinDiceParts(extra, bonus)
        end
    end
    if state.hunterMarked then
        local bonus = GetVsMarkBonusDice(attacker, skillId)
        if type(bonus) == "string" and bonus ~= "" then
            extra = JoinDiceParts(extra, bonus)
        end
    end
    if state.stunned then
        local bonus = FeatModHelper.GetSkillMod(attacker, skillId, "bonusVsStunDice", nil)
        if type(bonus) == "string" and bonus ~= "" then
            extra = JoinDiceParts(extra, bonus)
        end
    end
    if extra ~= "" then
        return JoinDiceParts(diceExpr, extra)
    end
    return diceExpr
end

function BattleSkill.GetPhysicalDamageDice(hero, skill, damageKind)
    local classId = GetClassId(hero)
    return ClassWeaponConfig.GetWeaponDice(classId) or "1d6"
end

function BattleSkill.GetSpellDamageDice(hero, skill, isMultiTarget, damageKind)
    local stype = skill and skill.skillType or E_SKILL_TYPE_NORMAL
    if stype == E_SKILL_TYPE_ULTIMATE then
        if isMultiTarget then
            return "6d6+3"
        end
        return "5d8+6"
    end
    if isMultiTarget then
        return "4d6+2"
    end
    return "3d8+4"
end

function BattleSkill.ApplyUnifiedDamageScale(attacker, defender, rawDamage, damageKind)
    local value = math.max(0, math.floor(tonumber(rawDamage) or 0))
    if value <= 0 then
        return 0
    end
    local kind = damageKind or "direct"
    local resist = defender and defender.resistances
    local vuln = defender and defender.vulnerabilities
    local immune = defender and defender.immunities
    if type(immune) == "table" and immune[kind] then
        return 0
    end
    if type(resist) == "table" and resist[kind] then
        value = math.floor(value * 0.5)
    end
    if type(vuln) == "table" and vuln[kind] then
        value = value * 2
    end
    return math.max(0, value)
end

local function NormalizeDamageMeta(attacker, opts)
    local Skill5eMeta = require("config.tables.skill_meta")
    opts = opts or {}

    if type(opts.meta) == "table" then
        return opts.meta
    end

    local skill = opts.skill
    if skill and skill.skillId then
        return Skill5eMeta.Get(skill.skillId)
    end

    if opts.kind == "spell" then
        return {
            kind = "spell",
            saveType = opts.saveType or "dex",
            isAOE = opts.isAOE == true,
            hardControl = opts.hardControl == true,
            onSaveSuccess = opts.onSaveSuccess or "half",
        }
    end

    if IsSpellClass(attacker) then
        return {
            kind = "spell",
            saveType = opts.saveType or "dex",
            isAOE = opts.isAOE == true,
            hardControl = opts.hardControl == true,
            onSaveSuccess = opts.onSaveSuccess or "half",
        }
    end

    return { kind = "physical" }
end

local function ResolveAttackMode(meta)
    local Skill5eMeta = require("config.tables.skill_meta")
    return Skill5eMeta.ResolveAttackMode(meta)
end

local function ApplyBattleIntentDamageModifiers(attacker, defender, rawDamage)
    local BattleBuff = require("modules.battle_buff")
    local value = math.max(0, math.floor(tonumber(rawDamage) or 0))
    if value <= 0 then
        return 0
    end

    local attackerPct = (BattleBuff.GetBuffStackNumBySubType(attacker, 840001) or 0) * 400
    if BattleBuff.GetBuffBySubType(attacker, 840003) then
        attackerPct = attackerPct + 3000
    elseif BattleBuff.GetBuffBySubType(attacker, 840002) then
        attackerPct = attackerPct + 1500
    end
    if attackerPct ~= 0 then
        value = math.floor(value * (1 + attackerPct / 10000))
    end

    local defenderPct = (BattleBuff.GetBuffStackNumBySubType(defender, 840001) or 0) * 400
    if BattleBuff.GetBuffBySubType(defender, 840003) then
        defenderPct = defenderPct + 2000
    end
    if defenderPct > 0 then
        value = math.floor(value / (1 + defenderPct / 10000))
    end

    return math.max(0, value)
end

local function ApplyRhythmDamageScalar(rawDamage)
    local scalar = tonumber(BattleRhythmConfig.damageScalar) or 1
    local value = math.max(0, math.floor(tonumber(rawDamage) or 0))
    if value <= 0 or scalar == 1 then
        return value
    end
    return math.max(0, math.floor(value * scalar))
end

local function ResolveWeaponDice(attacker, skillId, fallbackDice)
    local override = FeatModHelper.GetSkillMod(attacker, skillId, "weaponDiceOverride", nil)
    if type(override) == "string" and override ~= "" then
        return override
    end
    return fallbackDice or ""
end

function BattleSkill.ResolveScaledDamage(attacker, defender, opts)
    local BattleFormula = require("core.battle_formula")
    local Dice = require("core.dice")

    opts = opts or {}
    local skill = opts.skill
    local meta = NormalizeDamageMeta(attacker, opts)
    local attackMode = ResolveAttackMode(meta)
    local isSpellDamage = attackMode == "spell_save" or attackMode == "spell_attack"
    local diceScale = (BattleFormula.GetDiceScale and BattleFormula.GetDiceScale()) or 1
    local damageKind = opts.damageKind or (isSpellDamage and "spell" or "direct")
    local ignoreNatRules = (defender and defender.__ignoreNatRules == true) or (attacker and attacker.__ignoreNatRules == true)
    local result = {
        meta = meta,
        damageKind = damageKind,
        damage = 0,
    }
    local skillIdForMods = skill and (skill.skillId or skill.id) or (meta and meta.skillId) or opts.skillId

    if opts.skipCheck == true then
        local diceExpr = opts.damageDice or (meta and meta.damageDice) or "1d4"
        local diceTotal, diceDetail = Dice.Roll(diceExpr, { crit = false })
        local rolled = diceTotal * diceScale
        result.damageRoll = {
            expr = diceExpr,
            total = diceTotal,
            scaledTotal = rolled,
            parts = diceDetail and diceDetail.parts or {},
            crit = false,
        }
        if opts.noClassScalar ~= true then
            rolled = ApplyClassDiceScalar(attacker, rolled, isSpellDamage)
        end
        rolled = ApplyBattleIntentDamageModifiers(attacker, defender, rolled)
        result.damage = BattleSkill.ApplyUnifiedDamageScale(attacker, defender, ApplyRhythmDamageScalar(rolled), damageKind)
        return result
    end

    if attackMode == "spell_save" then
        local BuildPassiveCommon = require("skills.build_passive_common")
        local dc = tonumber(attacker and attacker.spellDC) or 10
        local saveType = meta.saveType or "dex"
        local saveBonus = 0
        if saveType == "con" then
            saveBonus = tonumber(defender and defender.saveCon) or 0
        elseif saveType == "wis" then
            saveBonus = tonumber(defender and defender.saveWis) or 0
        else
            saveBonus = tonumber(defender and defender.saveDex) or 0
        end
        saveBonus = saveBonus + (tonumber(BuildPassiveCommon.GetDefenderSaveBonus(defender, saveType)) or 0)

        local saveResult = BattleFormula.RollSave(defender, dc, saveBonus, {
            ignoreNatRules = ignoreNatRules,
        })
        result.save = saveResult

        local diceExpr = opts.damageDice
            or (meta and meta.damageDice)
            or (BattleSkill.GetSpellDamageDice and BattleSkill.GetSpellDamageDice(attacker, skill, meta and meta.isAOE, damageKind))
            or "1d6+3"
        diceExpr = AppendConditionalDamageDiceForTarget(attacker, defender, skillIdForMods, diceExpr)
        local rolled = 0
        local damageRoll = nil
        if not saveResult.success then
            local diceTotal, diceDetail = Dice.Roll(diceExpr, { crit = false })
            rolled = diceTotal * diceScale
            damageRoll = {
                expr = diceExpr,
                total = diceTotal,
                scaledTotal = rolled,
                parts = diceDetail and diceDetail.parts or {},
                crit = false,
            }
        else
            local successMode = meta.onSaveSuccess or "half"
            local diceTotal, diceDetail = Dice.Roll(diceExpr, { crit = false })
            local full = diceTotal * diceScale
            damageRoll = {
                expr = diceExpr,
                total = diceTotal,
                scaledTotal = full,
                parts = diceDetail and diceDetail.parts or {},
                crit = false,
            }
            if successMode == "half" then
                rolled = math.floor(full / 2)
            else
                rolled = 0
            end
        end
        result.damageRoll = damageRoll
        rolled = ApplyClassDiceScalar(attacker, rolled, true)
        rolled = ApplyBattleIntentDamageModifiers(attacker, defender, rolled)
        result.damage = BattleSkill.ApplyUnifiedDamageScale(attacker, defender, ApplyRhythmDamageScalar(rolled), damageKind)
        return result
    end

    local targetAC = opts.targetAC
    local BuildPassiveCommon = require("skills.build_passive_common")
    local defenderAcBonus = tonumber(BuildPassiveCommon.GetDefenderAcBonus(defender, attacker)) or 0
    if defenderAcBonus ~= 0 then
        local baseTargetAC = tonumber(targetAC)
        if baseTargetAC == nil then
            baseTargetAC = tonumber(defender and defender.ac) or 0
        end
        targetAC = baseTargetAC + defenderAcBonus
    end

    local attackBonus = opts.attackBonus
    if attackBonus == nil then
        if attackMode == "spell_attack" then
            attackBonus = tonumber(attacker and attacker.spellAttack) or tonumber(attacker and attacker.hit) or 0
        else
            attackBonus = tonumber(attacker and attacker.hit) or 0
        end
    end

    -- §6 bonusHit：技能级命中加值（来源 hero.buildState.skillMods[skillId].bonusHit）
    local bonusHitMod = FeatModHelper.GetSkillMod(attacker, skillIdForMods, "bonusHit", 0)
    if bonusHitMod ~= 0 then
        attackBonus = (tonumber(attackBonus) or 0) + bonusHitMod
    end
    attackBonus = (tonumber(attackBonus) or 0) + (tonumber(BuildPassiveCommon.GetAttackerHitBonus(attacker, defender, skillIdForMods)) or 0)
    attackBonus = (tonumber(attackBonus) or 0) + GetConditionalHitBonusForTarget(attacker, defender, skillIdForMods)

    local BattleBuff = require("modules.battle_buff")
    local blindBuff = attacker and BattleBuff.GetBuff(attacker, 880006) or nil
    if blindBuff then
        local blindPenalty = math.max(0, math.floor(tonumber(blindBuff.value) or 2))
        attackBonus = (tonumber(attackBonus) or 0) - blindPenalty
    end

    local hitResult = BattleFormula.RollHit(attacker, defender, {
        mode = BattleSkill.GetGridAttackRollMode(attacker, skill or skillIdForMods, opts.mode),
        attackBonus = attackBonus,
        targetAC = targetAC,
        ignoreNatRules = ignoreNatRules,
    })
    result.hit = hitResult
    -- §6 critThresholdDelta：技能级暴击阈值降低（delta>0 表示更易暴击）
    local critThresholdDelta = FeatModHelper.GetSkillMod(attacker, skillIdForMods, "critThresholdDelta", 0)
    local rawCritMin = tonumber(opts.critMin)
    if hitResult.hit and (rawCritMin ~= nil or critThresholdDelta > 0) then
        local baseCritMin = rawCritMin or 20
        local critMin = math.max(2, math.min(20, math.floor(baseCritMin - critThresholdDelta)))
        if (tonumber(hitResult.roll) or 0) >= critMin then
            hitResult.crit = true
        end
    end
    if hitResult.hit and opts.forceCrit == true then
        hitResult.crit = true
    end
    result.isCrit = hitResult.crit == true
    result.isDodged = not hitResult.hit

    if not hitResult.hit then
        return result
    end

    local diceExpr = nil
    if meta and meta.kind == "physical" then
        local weaponDice = ""
        if opts.noWeapon ~= true and meta.noWeapon ~= true then
            weaponDice = ResolveWeaponDice(attacker, skillIdForMods, ClassWeaponConfig.GetWeaponDice(GetClassId(attacker)))
        end
        local skillDice = opts.damageDice or (meta and meta.damageDice) or ""
        diceExpr = JoinDiceParts(weaponDice, skillDice)
        if diceExpr == "" then
            diceExpr = "1d6"
        end
    else
        diceExpr = opts.damageDice
            or (meta and meta.damageDice)
            or (BattleSkill.GetPhysicalDamageDice and BattleSkill.GetPhysicalDamageDice(attacker, skill, damageKind))
            or "1d6+2"
    end
    diceExpr = AppendConditionalDamageDiceForTarget(attacker, defender, skillIdForMods, diceExpr)
    local diceTotal, diceDetail = Dice.Roll(diceExpr, { crit = hitResult.crit == true })
    local rolled = diceTotal * diceScale
    result.damageRoll = {
        expr = diceExpr,
        total = diceTotal,
        scaledTotal = rolled,
        parts = diceDetail and diceDetail.parts or {},
        crit = hitResult.crit == true,
    }
    rolled = ApplyClassDiceScalar(attacker, rolled, attackMode == "spell_attack")
    rolled = ApplyPhysicalAbilityMod(attacker, rolled, meta, opts)
    rolled = ApplyWeaponDamageBonus(attacker, rolled, meta)
    rolled = ApplyBattleIntentDamageModifiers(attacker, defender, rolled)
    result.damage = BattleSkill.ApplyUnifiedDamageScale(attacker, defender, ApplyRhythmDamageScalar(rolled), damageKind)
    return result
end

-- Called after target takes damage. Used for 5e-style concentration/chant interruption.
function BattleSkill.OnDamagedInterrupt(target, damage)
    if not target or (tonumber(damage) or 0) <= 0 then
        return
    end
    local BattleFormula = require("core.battle_formula")
    if target.__pendingCast then
        local r = BattleFormula.RollConcentration(target, damage, { ignoreNatRules = target.__ignoreNatRules == true })
        if not r.success then
            Logger.Log(string.format("[CHANT] %s 吟唱被伤害打断 (DC=%d, total=%d)", target.name or "Unknown", r.dc or 0, r.total or 0))
            target.__pendingCast = nil
            BattleEvent.Publish(BattleVisualEvents.HERO_STATE_CHANGED, BattleVisualEvents.BuildHeroStateChanged(target))
        end
    end
    if target.__concentrationSkillId then
        local r = BattleFormula.RollConcentration(target, damage, { ignoreNatRules = target.__ignoreNatRules == true })
        if not r.success then
            Logger.Log(string.format("[CONC] %s 专注被打断 (skill=%s, DC=%d, total=%d)", target.name or "Unknown", tostring(target.__concentrationSkillId), r.dc or 0, r.total or 0))
            BattleSkill.ClearConcentration(target, "damaged")
        end
    end
end

-- 专注 (Concentration) 状态委托 battle_skill_concentration.lua。
-- 保留 BattleSkill.* 转发以保持 battle_buff.lua / skill_effect_registry.lua 的现有调用路径。
function BattleSkill.IsConcentrationBuff(skillId, buffId)
    return BattleSkillConcentration.IsConcentrationBuff(skillId, buffId)
end

function BattleSkill.ClearConcentration(hero, reason)
    return BattleSkillConcentration.ClearConcentration(hero, reason)
end

function BattleSkill.SetConcentration(hero, skillId, skill)
    return BattleSkillConcentration.SetConcentration(hero, skillId, skill)
end

--- 初始化英雄技能
---@param hero table 英雄对象
---@param skillsConfig table 技能配置列表
function BattleSkill.Init(hero, skillsConfig)
    if not hero then
        Logger.LogError("[BattleSkill.Init] hero is nil")
        return
    end

    hero.skills = hero.skills or {}
    hero.skillData = hero.skillData or {}
    hero.skillData.skillInstances = {}
    hero.skillData.coolDowns = {}

    -- 如果 skillsConfig 为空，尝试从 hero.skills 构建
    if not skillsConfig or #skillsConfig == 0 then
        Logger.LogWarning("[BattleSkill.Init] skillsConfig is empty for hero: " .. tostring(hero.name))
        
        -- 从 hero.skills 构建 skillsConfig
        if hero.skills and #hero.skills > 0 then
            skillsConfig = {}
            for _, skillData in ipairs(hero.skills) do
                local skillId
                if type(skillData) == "table" then
                    skillId = skillData.skillId
                else
                    skillId = skillData
                end
                
                if skillId then
                    table.insert(skillsConfig, {
                        skillId = skillId,
                        skillType = E_SKILL_TYPE_NORMAL,
                        name = resolveSkillDisplayName(skillId),
                        skillCost = 0
                    })
                end
            end
            Logger.Log(string.format("[BattleSkill.Init] 从 hero.skills 构建了 %d 个技能配置", #skillsConfig))
        else
            -- 没有技能时报错
            local errorMsg = string.format("[BattleSkill.Init] 错误：英雄 %s 没有配置任何技能！请检查英雄数据配置。", tostring(hero.name))
            Logger.LogError(errorMsg)
            error(errorMsg)
        end
    end

    Logger.Log(string.format("[BattleSkill.Init] %s 接收到 %d 个技能配置", tostring(hero.name), #skillsConfig))

    for i, skillConfig in ipairs(skillsConfig) do
        local skillId = skillConfig.skillId or skillConfig.id
        Logger.Log(string.format("[BattleSkill.Init] 处理技能配置 [%d]: skillId=%s, name=%s, type=%s", 
            i, tostring(skillId), tostring(skillConfig.name), tostring(skillConfig.skillType)))
        if skillId then
            local skill = BattleSkill.CreateSkillInstance(skillId, skillConfig)
            if skill then
                -- §6 cooldownDelta：技能级 CD ±N（来源 hero.buildState.skillMods[skillId].cooldownDelta）
                local cooldownDelta = FeatModHelper.GetSkillMod(hero, skillId, "cooldownDelta", 0)
                if cooldownDelta ~= 0 and (tonumber(skill.maxCoolDown) or 0) > 0 then
                    skill.maxCoolDown = math.max(0, math.floor((tonumber(skill.maxCoolDown) or 0) + cooldownDelta))
                end
                table.insert(hero.skills, skill)
                hero.skillData.skillInstances[skillId] = skill
                hero.skillData.coolDowns[skillId] = 0
                Logger.Log(string.format("[BattleSkill.Init] 成功创建技能实例: %s (type=%s)", 
                    tostring(skill.name), tostring(skill.skillType)))

                -- 被动技能注册到触发器系统
                if skill.skillType == E_SKILL_TYPE_PASSIVE or skill.isPassiveActive then
                    local BattlePassiveSkill = require("modules.battle_passive_skill")
                    local skillCfg = skill.skillConfig or SkillConfig.GetSkillConfig(skillId)
                    local passiveSkillData = {
                        skillId = skillId,
                        -- Register passives by the specific passive skillId (feature-level), not by classId.
                        classId = skillId,
                        isPassiveActive = true,
                        name = skill.name,
                    }
                    if PassiveDefs[passiveSkillData.classId] then
                        BattlePassiveSkill.AddPassiveSkill2TriggerTime(hero, passiveSkillData)
                        Logger.Log(string.format("[BattleSkill.Init] 注册被动技能: %s (classId=%s)",
                            skill.name, tostring(passiveSkillData.classId)))
                    else
                        Logger.LogWarning(string.format("[BattleSkill.Init] 跳过未配置被动模板的技能: %s (skillId=%s)",
                            tostring(skill.name), tostring(skillId)))
                    end
                end
            else
                Logger.LogWarning(string.format("[BattleSkill.Init] 技能 %s 创建失败，跳过", tostring(skillId)))
            end
        end
    end

    -- Optional: allow external systems (e.g. roguelike) to inject starting cooldowns.
    -- Keys are skillIds, values are integer rounds remaining.
    if type(hero.initialCooldowns) == "table" then
        for k, v in pairs(hero.initialCooldowns) do
            local sid = tonumber(k)
            if sid then
                local cd = math.max(0, math.floor(tonumber(v) or 0))
                hero.skillData.coolDowns[sid] = cd
            end
        end
    end

    BattleSkill.RefreshLimitedSkillCharges(hero)

    Logger.Log("[BattleSkill.Init] Initialized " .. #hero.skills .. " skills for hero: " .. tostring(hero.name))
end

--- 创建技能实例
---@param skillId number 技能ID
---@param skillConfig table 技能配置
---@return table 技能实例
function BattleSkill.CreateSkillInstance(skillId, skillConfig)
    -- 确保模块已初始化
    BattleSkill.InitModule()
    
    local configModule = SkillConfig

    local config = configModule.GetSkillConfig(skillId) or {}
    local skillType = config.skillType
    local skillParam = config.skillParam or {}
    local skillBuffs = config.buffs or {}
    local skillCooldown = config.cooldown or 0
    local skillCost = config.skillCost or 0
    local luaPath = config.luaFile

    -- 合并配置
    local mergedConfig = BattleSkill.MergeSkillConfig(config, skillConfig)
    
    -- 确定技能类型
    local finalSkillType = mergedConfig.skillType or E_SKILL_TYPE_NORMAL
    if skillType and mergedConfig.skillType == nil then
        -- Type 1=普通攻击, 2=主动技能, 3=大招, 4=被动
        if skillType == 1 then
            finalSkillType = E_SKILL_TYPE_NORMAL
        elseif skillType == 2 then
            finalSkillType = E_SKILL_TYPE_ACTIVE
        elseif skillType == 3 then
            finalSkillType = E_SKILL_TYPE_ULTIMATE
        elseif skillType == 4 then
            finalSkillType = E_SKILL_TYPE_PASSIVE
        end
    end
    
    local isPassiveActive = false
    if finalSkillType == E_SKILL_TYPE_PASSIVE then
        isPassiveActive = true
    end

    local skillName = resolveSkillDisplayName(skillId, mergedConfig)

    local skill = {
        -- 基础信息
        instanceId = GenerateSkillInstanceId(),
        skillId = skillId,
        skillType = finalSkillType,
        level = mergedConfig.level or 1,
        name = skillName,

        -- 冷却相关
        coolDown = 0,
        maxCoolDown = ResolveSkillCooldown(skillCooldown, mergedConfig.coolDown, mergedConfig.cooldown, mergedConfig.cd),

        -- 配置数据
        config = mergedConfig,
        
        -- 从统一技能表加载的数据
        skillParam = skillParam,
        skillBuffs = skillBuffs,
        -- 优先使用传入的 skillConfig.skillCost，否则使用配置表中的值
        skillCost = mergedConfig.skillCost or skillCost or 0,

        -- 技能目标配置
        castTarget = mergedConfig.castTarget or E_CAST_TARGET.Enemy,
        targetsSelections = mergedConfig.targetsSelections or TargetsSelections_Default,

        -- 技能效果配置
        buffData = mergedConfig.buffData,
        energyData = mergedConfig.energyData,

        -- 技能条件
        conditions = mergedConfig.conditions or {},

        -- Lua脚本路径
        luaFile = luaPath or mergedConfig.luaFile or "",
        luaFuncName = mergedConfig.luaFuncName or "",

        -- 额外数据
        extraData = mergedConfig.extraData or {},
        
        -- 当前技能配置附带数据
        isConfigSkill = true,
        isPassiveActive = isPassiveActive,
        skillConfig = configModule.GetSkillConfig(skillId),
    }

    if skill.skillConfig then
        if (not skill.maxCoolDown or skill.maxCoolDown <= 0) and (skill.skillConfig.cooldown or 0) > 0 then
            skill.maxCoolDown = skill.skillConfig.cooldown
        end
    end

    skill.targetsSelections = InferTargetsSelections(skill.skillConfig, mergedConfig, finalSkillType)
    skill.castTarget = skill.targetsSelections.castTarget or skill.castTarget
    skill.specialEffectTag = InferSpecialEffectTag(skillId, skill.skillConfig, mergedConfig)
    
    Logger.Log(string.format("[BattleSkill.CreateSkillInstance] 技能 %d: skillConfig=%s",
        skillId, tostring(skill.skillConfig)))
    if skill.skillConfig then
        Logger.Log(string.format("[BattleSkill.CreateSkillInstance]   classId=%s, name=%s",
            tostring(skill.skillConfig.classId), tostring(skill.skillConfig.name)))
    end

    Logger.Log(string.format("[BattleSkill.CreateSkillInstance] 技能 %d (类型:%d) Lua路径: %s",
        skillId, skillType or 0, skill.luaFile or "nil"))

    return skill
end

--- 合并技能配置
---@param baseConfig table 基础配置
---@param overrideConfig table 覆盖配置
---@return table 合并后的配置
function BattleSkill.MergeSkillConfig(baseConfig, overrideConfig)
    baseConfig = baseConfig or {}
    overrideConfig = overrideConfig or {}

    local merged = {}
    for k, v in pairs(baseConfig) do
        merged[k] = v
    end
    for k, v in pairs(overrideConfig) do
        merged[k] = v
    end

    return merged
end

--- 获取技能当前冷却时间
---@param hero table 英雄对象
---@param skillId number 技能ID
---@return number 当前冷却时间
function BattleSkill.GetSkillCurCoolDown(hero, skillId)
    if not hero or not hero.skillData or not hero.skillData.coolDowns then
        return 0
    end
    return hero.skillData.coolDowns[skillId] or 0
end

local function EnsureLimitedChargeState(hero)
    if not hero then
        return nil, nil
    end
    hero.skillData = hero.skillData or {}
    hero.skillData.limitedCharges = hero.skillData.limitedCharges or {}
    hero.skillData.limitedChargesMax = hero.skillData.limitedChargesMax or {}
    return hero.skillData.limitedCharges, hero.skillData.limitedChargesMax
end

local function ComputeLimitedSkillMaxCharges(hero, skillId)
    return math.max(
        1,
        1
            + math.max(0, math.floor(FeatModHelper.GetSkillMod(hero, skillId, "secondWindCharges", 0)))
            + math.max(0, math.floor(FeatModHelper.GetSkillMod(hero, skillId, "chargesDelta", 0)))
    )
end

function BattleSkill.RefreshLimitedSkillCharges(hero)
    local charges, maxCharges = EnsureLimitedChargeState(hero)
    if not charges or not maxCharges then
        return
    end

    local limitedSkillIds = {}
    local sourceSkills = hero.skills or {}
    if #sourceSkills == 0 and hero.skillData and hero.skillData.skillInstances then
        for _, skill in pairs(hero.skillData.skillInstances) do
            sourceSkills[#sourceSkills + 1] = skill
        end
    end

    for _, skill in ipairs(sourceSkills) do
        if skill and skill.skillType == E_SKILL_TYPE_LIMITED and skill.skillId then
            local skillId = tonumber(skill.skillId)
            local skillMaxCharges = ComputeLimitedSkillMaxCharges(hero, skillId)
            limitedSkillIds[skillId] = true
            maxCharges[skillId] = skillMaxCharges
            local current = tonumber(charges[skillId])
            if current == nil then
                charges[skillId] = skillMaxCharges
            else
                charges[skillId] = math.max(0, math.min(current, skillMaxCharges))
            end
        end
    end

    for skillId in pairs(maxCharges) do
        if not limitedSkillIds[skillId] then
            maxCharges[skillId] = nil
            charges[skillId] = nil
        end
    end

    local totalCharges = 0
    local totalMaxCharges = 0
    for skillId, skillMaxCharges in pairs(maxCharges) do
        totalMaxCharges = totalMaxCharges + math.max(0, tonumber(skillMaxCharges) or 0)
        totalCharges = totalCharges + math.max(0, tonumber(charges[skillId]) or tonumber(skillMaxCharges) or 0)
    end
    if totalMaxCharges > 0 then
        hero.ultimateChargesMax = totalMaxCharges
        hero.ultimateCharges = totalCharges
    end
end

function BattleSkill.GetLimitedSkillCharges(hero, skillId)
    if not hero or skillId == nil then
        return nil, nil
    end
    local charges, maxCharges = EnsureLimitedChargeState(hero)
    local sid = tonumber(skillId)
    if maxCharges[sid] == nil then
        BattleSkill.RefreshLimitedSkillCharges(hero)
    end
    return tonumber(charges[sid]), tonumber(maxCharges[sid])
end

function BattleSkill.HasLimitedSkillCharge(hero, skillId)
    local curCharges, maxCharges = BattleSkill.GetLimitedSkillCharges(hero, skillId)
    if maxCharges == nil then
        return true
    end
    if curCharges == nil then
        curCharges = maxCharges
    end
    return curCharges > 0
end

function BattleSkill.ConsumeLimitedSkillCharge(hero, skillId)
    local charges, maxCharges = EnsureLimitedChargeState(hero)
    local sid = tonumber(skillId)
    if sid == nil then
        return false
    end
    if maxCharges[sid] == nil then
        BattleSkill.RefreshLimitedSkillCharges(hero)
    end
    local current = tonumber(charges[sid])
    local skillMaxCharges = tonumber(maxCharges[sid])
    if skillMaxCharges == nil then
        return true
    end
    if current == nil then
        current = skillMaxCharges
    end
    if current <= 0 then
        return false
    end
    charges[sid] = math.max(0, current - 1)
    BattleSkill.RefreshLimitedSkillCharges(hero)
    return true
end

--- 设置技能冷却时间
---@param hero table 英雄对象
---@param skillId number 技能ID
---@param cd number 冷却时间
function BattleSkill.SetSkillCurCoolDown(hero, skillId, cd)
    if not hero or not hero.skillData then
        Logger.LogError("[BattleSkill.SetSkillCurCoolDown] hero or hero.skillData is nil")
        return
    end

    hero.skillData.coolDowns = hero.skillData.coolDowns or {}
    hero.skillData.coolDowns[skillId] = math.max(0, cd)

    local skill = hero.skillData.skillInstances and hero.skillData.skillInstances[skillId]
    if skill then
        skill.coolDown = hero.skillData.coolDowns[skillId]
    end
end

--- 减少所有技能冷却时间
---@param hero table 英雄对象
---@param amount number 减少的冷却时间
function BattleSkill.ReduceCoolDown(hero, amount)
    if not hero or not hero.skillData or not hero.skillData.coolDowns then
        return
    end

    amount = amount or 1
    for skillId, cd in pairs(hero.skillData.coolDowns) do
        if cd > 0 then
            local newCd = math.max(0, cd - amount)
            hero.skillData.coolDowns[skillId] = newCd

            local skill = hero.skillData.skillInstances and hero.skillData.skillInstances[skillId]
            if skill then
                skill.coolDown = newCd
            end
        end
    end
end

local function BuildFallbackTimeline(hero, targets, skill)
    return {
        { frame = 0, op = "cast", effect = "cast_basic" },
        {
            frame = 10,
            op = "attack",
            execute = function()
                local resolvedTargets = {}
                local dmg = BattleSkill.ExecuteDefaultAttackWithPassive(hero, targets, skill, resolvedTargets) or 0
                -- Frame targets must reflect protection redirects (e.g. fighter guard) so the
                -- web layer can drive melee clashes/damage animations against the actual defender.
                local frameTargets = (#resolvedTargets > 0) and resolvedTargets or targets
                return { damage = dmg, targets = frameTargets }
            end
        }
    }
end

local function GenerateBasicAttackActionToken(hero)
    if not hero then
        return 0
    end
    hero.__basicAttackActionSeq = (tonumber(hero.__basicAttackActionSeq) or 0) + 1
    return hero.__basicAttackActionSeq
end

local function ResolveBasicAttackCastMeta(hero, skillId, opts)
    local SkillRuntimeConfig = require("config.tables.skill_runtime")
    if not SkillRuntimeConfig.IsBasicAttackSkill or not SkillRuntimeConfig.IsBasicAttackSkill(skillId) then
        return nil
    end
    opts = opts or {}
    local actionToken = tonumber(opts.basicAttackActionToken) or 0
    if actionToken <= 0 then
        actionToken = GenerateBasicAttackActionToken(hero)
    end
    return {
        basicAttackActionToken = actionToken,
        basicAttackActionSource = opts.basicAttackActionSource or "normal_action",
        basicAttackIsFollowUp = opts.basicAttackIsFollowUp == true,
        gridFeatSecondAttack = opts.gridFeatSecondAttack == true,
    }
end

local function FinalizeSkillCast(hero, skill, totalDamage, onComplete, castMeta)
    local BattlePassiveSkill = require("modules.battle_passive_skill")
    local BattleEnergy = require("modules.battle_energy")
    local BuildPassiveCommon = require("skills.build_passive_common")
    local releaseCommittedChant = hero
        and hero.__releasingPendingCastSkillId
        and skill
        and tonumber(hero.__releasingPendingCastSkillId) == tonumber(skill.skillId)
    if skill and skill.skillType == E_SKILL_TYPE_NORMAL then
        local atkFinishTarget = hero and hero.__lastNormalAttackTarget or nil
        -- 5e 一次伤害事件：在 OnNormalAtkFinish 期间开 bucket，让偷袭/狩猎标记/暮影射击/咒誓打击等
        -- 附加伤害只 roll dice 累加，不立即 ApplyDamage；钩子结束后统一作为合并附加伤害一次结算，
        -- 同 type 减伤一次、UI 飘字一个数字。
        BuildPassiveCommon.OpenBonusDamageBucket(hero, atkFinishTarget)
        BattlePassiveSkill.RunSkillOnNormalAtkFinish(hero, {
            damageDealt = totalDamage or 0,
            skillId = skill.skillId,
            skillType = skill.skillType,
            target = atkFinishTarget,
            basicAttackActionToken = castMeta and castMeta.basicAttackActionToken or nil,
            basicAttackActionSource = castMeta and castMeta.basicAttackActionSource or nil,
            basicAttackIsFollowUp = castMeta and castMeta.basicAttackIsFollowUp == true or false,
            gridFeatSecondAttack = castMeta and castMeta.gridFeatSecondAttack == true or false,
        })
        local bucketRaw, bucketInfo = BuildPassiveCommon.CloseBonusDamageBucket(hero)
        if bucketRaw > 0 and atkFinishTarget and not atkFinishTarget.isDead then
            local entries = bucketInfo and bucketInfo.entries or nil
            local primaryEntry = entries and entries[1] or nil
            local BattleDmgHeal = require("modules.battle_dmg_heal")
            BattleDmgHeal.ApplyDamage(atkFinishTarget, bucketRaw, hero, {
                damageKind = (primaryEntry and primaryEntry.damageKind) or "direct",
                skillId = primaryEntry and primaryEntry.skillId or nil,
                skillName = primaryEntry and primaryEntry.skillName or "附加伤害",
                preferSkillColor = true,
                damageRoll = BuildPassiveCommon.MergeBucketDamageRolls(entries),
            })
        end
        if hero then
            hero.__lastNormalAttackTarget = nil
        end
    end

    BuildPassiveCommon.ResolveQueuedReactions(hero)

    local energyStats = hero and hero.__energyCastStats or nil
    if energyStats and (
        (energyStats.successfulHits or 0) > 0
        or (energyStats.killCount or 0) > 0
        or energyStats.didCrit
    ) then
        BattleEnergy.OnSkillHit(hero, skill, energyStats)
    elseif (totalDamage or 0) > 0 then
        BattleEnergy.OnSkillHit(hero, skill, { successfulHits = 1 })
    end

    if hero then
        hero.__energyCastStats = nil
    end

    if not releaseCommittedChant and not (castMeta and castMeta.ignoreCooldown == true) then
        BattleSkill.SetSkillCurCoolDown(hero, skill.skillId, skill.maxCoolDown)
    end

    if skill.skillType == E_SKILL_TYPE_LIMITED and not releaseCommittedChant then
        BattleSkill.ConsumeLimitedSkillCharge(hero, skill.skillId)
        local charges = BattleSkill.GetLimitedSkillCharges(hero, skill.skillId)
        Logger.Log(string.format("[CastSkillInSeq] %s 释放限次技能消耗次数: skillId=%s remain=%s total=%d/%d",
            hero.name or "Unknown",
            tostring(skill.skillId),
            tostring(charges),
            tonumber(hero.ultimateCharges) or 0,
            tonumber(hero.ultimateChargesMax) or 0))
    end

    if hero and releaseCommittedChant then
        hero.__releasingPendingCastSkillId = nil
    end

    Logger.Log("[BattleSkill.CastSkillInSeq] Skill cast success: " .. tostring(skill.skillId) .. ", hero: " .. tostring(hero.name))
    if type(onComplete) == "function" then
        onComplete(true, {
            totalDamage = totalDamage or 0,
            succeeded = true,
        })
    end
end

local function NormalizeCastTargets(skill, targets)
    if not targets or #targets <= 1 then
        return targets
    end
    if BattleSkill.IsMultiTargetSkill(skill) then
        return targets
    end
    return { targets[1] }
end

local BattleGrid = require("modules.battle_grid")

local function GetNormalSkill(hero)
    for _, skill in ipairs(hero.skills or {}) do
        if skill.skillType == E_SKILL_TYPE_NORMAL then
            local instances = hero.skillData and hero.skillData.skillInstances
            return (instances and instances[skill.skillId]) or skill
        end
    end
end

local function PrepareSkillCast(hero, target, skillId, opts)
    opts = opts or {}
    if not hero then
        Logger.LogError("[BattleSkill.CastSkillInSeq] hero is nil")
        return nil
    end

    local skill = hero.skillData and hero.skillData.skillInstances and hero.skillData.skillInstances[skillId]
    if not skill then
        Logger.LogError("[BattleSkill.CastSkillInSeq] Skill not found: " .. tostring(skillId))
        return nil
    end

    if not BattleSkill.CheckSkillCondition(hero, skill) then
        Logger.Log("[BattleSkill.CastSkillInSeq] Skill condition check failed: " .. tostring(skillId))
        return nil
    end

    local curCd = BattleSkill.GetSkillCurCoolDown(hero, skillId)
    if curCd > 0 and opts.ignoreCooldown ~= true then
        Logger.Log("[BattleSkill.CastSkillInSeq] Skill in cooldown: " .. tostring(skillId) .. ", cd: " .. curCd)
        return nil
    end

    if skill.skillType == E_SKILL_TYPE_LIMITED then
        if not BattleSkill.HasLimitedSkillCharge(hero, skillId) then
            Logger.Log("[BattleSkill.CastSkillInSeq] Skill has no charges: " .. tostring(skillId))
            return nil
        end
    end

    local targets = nil
    if type(opts.resolvedTargets) == "table" and #opts.resolvedTargets > 0 then
        targets = opts.resolvedTargets
    elseif target then
        targets = { target }
    else
        targets = BattleSkill.SelectTarget(hero, skill)
    end
    targets = BattleSkill.FilterGridTargets(hero, opts.gridTargetingSkill or skill, targets, opts.gridAttackOrigin)
    if not targets or #targets == 0 then
        Logger.LogWarning("[BattleSkill.CastSkillInSeq] No valid targets for skill: " .. tostring(skillId))
        return nil
    end
    targets = NormalizeCastTargets(skill, targets)

    hero.__energyCastStats = {
        successfulHits = 0,
        killCount = 0,
        didCrit = false,
    }

    return skill, targets
end

--- 释放普通攻击（小技能）
---@param hero table 攻击者
---@param target table 目标
---@return boolean 是否释放成功
function BattleSkill.CastSmallSkill(hero, target, opts)
    if not hero or not hero.skills then
        Logger.LogError("[BattleSkill.CastSmallSkill] hero or hero.skills is nil")
        return false
    end

    -- 查找普通攻击技能
    local normalSkill = GetNormalSkill(hero)

    if not normalSkill then
        Logger.LogWarning("[BattleSkill.CastSmallSkill] No normal skill found for hero: " .. tostring(hero.name))
        return false
    end

    local succeeded = BattleSkill.CastSkillInSeqWithResult(hero, target, normalSkill.skillId, opts)
    return succeeded
end

local function ExecuteInlineBasicAttackCast(hero, target, normalSkill, opts)
    local BattlePassiveSkill = require("modules.battle_passive_skill")
    local BattleVisualEvents = require("ui.battle_visual_events")
    local BattleEvent = require("core.battle_event")
    opts = opts or {}

    if not hero or not normalSkill or not target or target.isDead then
        return false, { totalDamage = 0, succeeded = false }
    end

    if not BattleSkill.CanBasicAttackTarget(hero, target, opts.gridTargetingSkill or normalSkill, opts.gridAttackOrigin) then
        return false, { totalDamage = 0, succeeded = false, reason = "unreachable_target" }
    end

    local targets = { target }
    local castMeta = ResolveBasicAttackCastMeta(hero, normalSkill.skillId, opts)
    hero.__energyCastStats = {
        successfulHits = 0,
        killCount = 0,
        didCrit = false,
    }

    BattleSkill.TriggerSkillCastEvent(hero, normalSkill, targets)
    hero.__lastNormalAttackTarget = target
    BattlePassiveSkill.RunSkillOnNormalAtkStart(hero, { target = target, skillId = normalSkill.skillId })
    if hero.classId == 5 or hero.class == 5 then
        BattleEvent.Publish(BattleVisualEvents.SKILL_TIMELINE_FRAME,
            BattleVisualEvents.BuildSkillTimelineFrame(hero, normalSkill, {
                frame = 12,
                op = "projectile",
                effect = "ranger_basic_attack_projectile",
                target = target,
            }, 2))
    elseif BattleGrid.Position(hero) and BattleSkill.GetGridSkillRules(normalSkill).gridRange == 1 then
        BattleEvent.Publish(BattleVisualEvents.SKILL_TIMELINE_FRAME,
            BattleVisualEvents.BuildSkillTimelineFrame(hero, normalSkill, {
                frame = 12,
                op = "attack",
                target = target,
            }, 2))
    end

    local totalDamage = BattleSkill.ExecuteDefaultAttackWithPassive(hero, targets, normalSkill) or 0
    local completed = nil
    FinalizeSkillCast(hero, normalSkill, totalDamage, function(succeeded, result)
        completed = {
            succeeded = succeeded,
            result = result,
        }
    end, castMeta)

    return completed and completed.succeeded or false, completed and completed.result or {
        totalDamage = totalDamage,
        succeeded = true,
    }
end

function BattleSkill.CastSmallSkillWithResult(hero, target, opts)
    if not hero or not hero.skills then
        Logger.LogError("[BattleSkill.CastSmallSkillWithResult] hero or hero.skills is nil")
        return false, nil
    end

    local normalSkill = GetNormalSkill(hero)

    if not normalSkill then
        Logger.LogWarning("[BattleSkill.CastSmallSkillWithResult] No normal skill found for hero: " .. tostring(hero.name))
        return false, nil
    end

    local SkillTimeline = require("core.skill_timeline")
    if SkillTimeline.IsRunning and SkillTimeline.IsRunning() then
        return ExecuteInlineBasicAttackCast(hero, target, normalSkill, opts)
    end

    return BattleSkill.CastSkillInSeqWithResult(hero, target, normalSkill.skillId, opts)
end

function BattleSkill.StartSkillCastInSeq(hero, target, skillId, onComplete, opts)
    opts = opts or {}
    if hero and hero.__pendingCast and not opts.ignoreChant then
        if type(onComplete) == "function" then
            onComplete(false, { totalDamage = 0, succeeded = false, reason = "pending_cast" })
        end
        return false
    end

    local skill, targets = PrepareSkillCast(hero, target, skillId, opts)
    if not skill then
        if type(onComplete) == "function" then
            onComplete(false, { totalDamage = 0, succeeded = false })
        end
        return false
    end

    -- Chanting: delay execution and create an interruptible window.
    local Skill5eMeta = require("config.tables.skill_meta")
    local meta = Skill5eMeta.Get(skillId)
    if not opts.ignoreChant and meta and tonumber(meta.chantTurns) and tonumber(meta.chantTurns) > 0 then
        BattleSkill.SetSkillCurCoolDown(hero, skillId, skill.maxCoolDown)
        if skill.skillType == E_SKILL_TYPE_LIMITED then
            if not BattleSkill.ConsumeLimitedSkillCharge(hero, skillId) then
                if type(onComplete) == "function" then
                    onComplete(false, { totalDamage = 0, succeeded = false, reason = "no_charges" })
                end
                return false
            end
            local charges = BattleSkill.GetLimitedSkillCharges(hero, skillId)
            Logger.Log(string.format("[CHANT] %s 开始吟唱时预扣次数: skillId=%s remain=%s total=%d/%d",
                hero.name or "Unknown",
                tostring(skillId),
                tostring(charges),
                tonumber(hero.ultimateCharges) or 0,
                tonumber(hero.ultimateChargesMax) or 0))
        end
        -- Do not start timeline now. The battle loop wis count down and release later.
        local targetIds = {}
        for _, resolvedTarget in ipairs(targets or {}) do
            local resolvedId = resolvedTarget and (resolvedTarget.instanceId or resolvedTarget.id) or nil
            if resolvedId ~= nil then
                targetIds[#targetIds + 1] = resolvedId
            end
        end
        hero.__pendingCast = {
            skillId = skillId,
            skillName = skill and skill.name,
            targetId = targets and targets[1] and (targets[1].instanceId or targets[1].id) or nil,
            targetIds = targetIds,
            remainTurns = tonumber(meta.chantTurns),
            committed = true,
        }
        Logger.Log(string.format("[CHANT] %s 开始吟唱 %s (%d)",
            hero.name or "Unknown",
            tostring(skill and skill.name or skillId),
            hero.__pendingCast.remainTurns))
        BattleEvent.Publish(BattleVisualEvents.HERO_STATE_CHANGED, BattleVisualEvents.BuildHeroStateChanged(hero))
        if type(onComplete) == "function" then
            onComplete(true, { totalDamage = 0, succeeded = true, chanting = true })
        end
        return true
    end

    local SkillTimeline = require("core.skill_timeline")
    if SkillTimeline.IsRunning and SkillTimeline.IsRunning() then
        if type(onComplete) == "function" then
            onComplete(false, { totalDamage = 0, succeeded = false, reason = "timeline_busy" })
        end
        return false
    end

    local castMeta = ResolveBasicAttackCastMeta(hero, skillId, opts) or {}
    castMeta.ignoreCooldown = opts.ignoreCooldown == true

    BattleSkill.TriggerSkillCastEvent(hero, skill, targets)

    local BattlePassiveSkill = require("modules.battle_passive_skill")
    if skill and skill.skillType == E_SKILL_TYPE_NORMAL then
        hero.__lastNormalAttackTarget = targets and targets[1] or nil
        BattlePassiveSkill.RunSkillOnNormalAtkStart(hero, { target = targets[1], skillId = skillId })
    end

    local skillLua = BattleSkill.LoadSkillLua(skillId)
    local timeline = nil
    if skillLua and skillLua.BuildTimeline then
        local ok, builtTimeline = pcall(skillLua.BuildTimeline, hero, targets, skill)
        if ok and type(builtTimeline) == "table" and #builtTimeline > 0 then
            timeline = builtTimeline
        else
            Logger.LogWarning(string.format("[BattleSkill.CastSkillInSeq] BuildTimeline failed or empty: %s", tostring(skillId)))
        end
    end

    if not timeline or #timeline == 0 then
        Logger.Log("[BattleSkill.CastSkillInSeq] 执行默认普通攻击 (timeline)")
        timeline = BuildFallbackTimeline(hero, targets, skill)
    end

    local started = SkillTimeline.Start(hero, targets, skill, timeline, function(succeeded, result)
        if not succeeded then
            if type(onComplete) == "function" then
                onComplete(false, result or { totalDamage = 0, succeeded = false })
            end
            return
        end

        local totalDamage = (result and result.totalDamage or 0)
        FinalizeSkillCast(hero, skill, totalDamage, onComplete, castMeta)
    end)

    if not started then
        if type(onComplete) == "function" then
            onComplete(false, { totalDamage = 0, succeeded = false })
        end
        return false
    end

    return true
end

--- 释放指定技能
---@param hero table 攻击者
---@param target table 目标
---@param skillId number 技能ID
---@return boolean 是否释放成功
function BattleSkill.CastSkillInSeq(hero, target, skillId, opts)
    local succeeded = BattleSkill.CastSkillInSeqWithResult(hero, target, skillId, opts)
    return succeeded
end

function BattleSkill.CastSkillInSeqWithResult(hero, target, skillId, opts)
    local completed = nil
    local started = BattleSkill.StartSkillCastInSeq(hero, target, skillId, function(succeeded, result)
        completed = {
            succeeded = succeeded,
            result = result,
        }
    end, opts)
    if not started then
        return false
    end

    local SkillTimeline = require("core.skill_timeline")
    while SkillTimeline.IsRunning() do
        SkillTimeline.Update()
    end

    return completed and completed.succeeded or false, completed and completed.result or nil
end

function BattleSkill.CastBasicAttackAction(hero, target, opts)
    opts = opts or {}
    local actionToken = tonumber(opts.basicAttackActionToken) or 0
    if actionToken <= 0 then
        actionToken = GenerateBasicAttackActionToken(hero)
    end
    return BattleSkill.CastSmallSkillWithResult(hero, target, {
        basicAttackActionToken = actionToken,
        basicAttackActionSource = opts.basicAttackActionSource or "normal_action",
        basicAttackIsFollowUp = opts.basicAttackIsFollowUp == true,
        gridTargetingSkill = opts.gridTargetingSkill,
    })
end

--- 执行默认普通攻击（带被动技能触发）
---@param hero table 攻击者
---@param targets table 目标列表
---@param skill table 技能对象
---@param outResolvedTargets table|nil 可选输出参数：收集经过护卫等保护重定向后实际命中的目标
---@return number 总伤害值（用于吸血等被动技能）
function BattleSkill.ExecuteDefaultAttackWithPassive(hero, targets, skill, outResolvedTargets)
    if not hero or not targets or #targets == 0 then
        return 0
    end

    local BattlePassiveSkill = require("modules.battle_passive_skill")

    -- Dice-first: default attacks rely on dice/meta, not damageRate/healRate multipliers.
    local totalDamage = 0
    local energyStats = hero.__energyCastStats
    local resolvedSeen = {}

    -- 对每个目标执行效果
    for _, target in ipairs(targets) do
        if target and not target.isDead then
            local BuildPassiveCommon = require("skills.build_passive_common")
            local originalTarget = target
            local actualTarget, protectionMeta = BuildPassiveCommon.ResolveProtectedDefender(target, {
                attacker = hero,
                skill = skill,
            })
            hero.__lastNormalAttackTarget = actualTarget
            if outResolvedTargets and actualTarget then
                local resolvedId = actualTarget.instanceId or actualTarget.id
                if resolvedId and not resolvedSeen[resolvedId] then
                    resolvedSeen[resolvedId] = true
                    outResolvedTargets[#outResolvedTargets + 1] = actualTarget
                end
            end
            local damageResult = BattleSkill.ResolveScaledDamage(hero, actualTarget, BuildPassiveCommon.BuildBasicAttackResolveOpts(hero, actualTarget, skill))
            local damage = tonumber(damageResult and damageResult.damage) or 0
            local damageContext = {
                attacker = hero,
                target = actualTarget,
                originalTarget = originalTarget,
                damage = damage,
                damageKind = "physical",
                skillId = skill and skill.skillId or nil,
                attackRoll = damageResult and damageResult.hit or nil,
                attackHit = damageResult and damageResult.hit and damageResult.hit.hit == true or false,
            }

            BattlePassiveSkill.RunSkillOnDefBeforeDmg(actualTarget, damageContext)
            BuildPassiveCommon.ApplyTeamProtections(actualTarget, {
                attacker = hero,
                damageContext = damageContext,
                skill = skill,
                originalDefender = originalTarget,
                guardDefender = protectionMeta and protectionMeta.guard or nil,
            })
            damage = math.max(0, math.floor(damageContext.damage or damage))
            if damage > 0 then
                local bonusDamage, bonusDamageRoll = BuildPassiveCommon.RollBasicAttackBonusDamage(hero, actualTarget)
                if bonusDamage > 0 then
                    damage = damage + bonusDamage
                    if damageResult and bonusDamageRoll then
                        damageResult.damageRoll = BuildPassiveCommon.MergeDamageRolls(
                            damageResult.damageRoll,
                            bonusDamageRoll)
                    end
                end
                local okBarbarian, BarbarianBuildPassives = pcall(require, "skills.barbarian_build_passives")
                if okBarbarian and BarbarianBuildPassives and BarbarianBuildPassives.ApplyBerserkDamageBonus then
                    damage = BarbarianBuildPassives.ApplyBerserkDamageBonus(hero, damage)
                end
                local runtime = BuildPassiveCommon.EnsureRuntime(hero)
                local multiplier = tonumber(runtime.pendingBasicAttackDamageMultiplier) or 1
                if multiplier > 0 and multiplier ~= 1 then
                    local scaledDamage = math.max(0, math.floor(damage * multiplier))
                    if scaledDamage ~= damage then
                        BuildPassiveCommon.PublishCombatLog(string.format("%s 触发%s：对 %s 的本次箭雨伤害缩放为 %d%%（%d -> %d）",
                            hero.name or "Unknown",
                            runtime.pendingBasicAttackDamageMultiplierLabel or "箭雨",
                            actualTarget.name or "目标",
                            math.floor(multiplier * 100 + 0.5),
                            damage,
                            scaledDamage))
                    end
                    damage = scaledDamage
                end
            end
            totalDamage = totalDamage + damage

            -- 使用 ApplyDamage 应用伤害（会触发事件）
            local BattleDmgHeal = require("modules.battle_dmg_heal")
            local hitMissed = damageResult and damageResult.hit and damageResult.hit.hit == false
            if not hitMissed then
                -- 命中或豁免（含被减免到 0）：始终调用 ApplyDamage，由其内部决定是否发送 0 伤事件
                local BuildPassiveCommonForRoll = require("skills.build_passive_common")
                local rollParams = BuildPassiveCommonForRoll.BuildDamageEventRollParams(
                    damageResult,
                    damageResult and damageResult.meta or nil)
                BattleDmgHeal.ApplyDamage(actualTarget, damage, hero, {
                    isCrit = damageResult and damageResult.isCrit or false,
                    isDodged = damageResult and damageResult.isDodged or false,
                    isBlocked = damageResult and damageResult.isBlock or false,
                    skillId = skill and skill.skillId or nil,
                    skillName = skill and skill.name or nil,
                    damageKind = "direct",
                    attackRoll = rollParams.attackRoll,
                    saveRoll = rollParams.saveRoll,
                    damageRoll = rollParams.damageRoll,
                    saveType = rollParams.saveType,
                    onSaveSuccess = rollParams.onSaveSuccess,
                })
                if damage > 0 then
                    local okBarbarian2, BarbarianBuildPassives2 = pcall(require, "skills.barbarian_build_passives")
                    if okBarbarian2 and BarbarianBuildPassives2 and BarbarianBuildPassives2.ApplyRageLifesteal then
                        BarbarianBuildPassives2.ApplyRageLifesteal(hero, damage, skill and skill.name or "普通攻击")
                    end
                end
            else
                -- Log miss/save for readability (design goal: readable outcomes).
                Logger.Log(string.format("[HIT] %s 对 %s 未命中 (roll=%d total=%d vs AC=%d)",
                    hero.name or "Unknown",
                    actualTarget.name or "Unknown",
                    damageResult.hit.roll or 0,
                    damageResult.hit.total or 0,
                    damageResult.hit.targetAC or 0))
                BattleEvent.Publish(BattleVisualEvents.MISS, BattleVisualEvents.BuildCombatEvent(
                    BattleVisualEvents.MISS,
                    hero,
                    actualTarget,
                    {
                        skillId = skill and skill.skillId or nil,
                        skillName = skill and skill.name or nil,
                        attackRoll = damageResult.hit,
                    }))
            end

            if damage > 0 and energyStats then
                energyStats.successfulHits = (energyStats.successfulHits or 0) + 1
            end

            Logger.Log(string.format("[ExecuteDefaultAttackWithPassive] %s 对 %s 造成 %d 点伤害",
                hero.name or "Unknown",
                actualTarget.name or "Unknown",
                damage))

            -- 触发目标受击后被动技能 (DefAfterDmg)
            BattlePassiveSkill.RunSkillOnDefAfterDmg(actualTarget, {attacker = hero, damage = damage})

            -- 触发伤害相关Buff
            BattleSkill.TriggerDamageBuffs(hero, actualTarget, damage)

            -- 检查是否击杀
            if actualTarget.isDead or actualTarget.hp <= 0 then
                -- 触发击杀被动技能 (DmgMakeKill)
                BattlePassiveSkill.RunSkillOnDmgMakeKill(hero, {target = actualTarget})
            end
            BuildPassiveCommon.AfterBasicAttackResolved(hero, actualTarget, damage, damageResult)
        end
    end

    return totalDamage
end

local function ApplyUnifiedHealModifiers(healer, rawHeal)
    local healAmount = math.max(0, math.floor(tonumber(rawHeal) or 0))
    if healAmount <= 0 then
        return 0
    end

    -- Keep legacy aura / war-spirit interactions (used by B1 passives) even in 5e dice mode.
    local BattleBuff = require("modules.battle_buff")
    local warSpiritPct = (BattleBuff.GetBuffStackNumBySubType(healer, 840001) or 0) * 400
    local auraPct = 0
    if BattleBuff.GetBuffBySubType(healer, 840003) then
        auraPct = 3000
    elseif BattleBuff.GetBuffBySubType(healer, 840002) then
        auraPct = 1500
    end
    local auraTotal = warSpiritPct + auraPct
    if auraTotal ~= 0 then
        healAmount = math.floor(healAmount * (1 + auraTotal / 10000))
    end

    local healingFlatBonus = healer and healer.healingFlatBonus or 0
    if healingFlatBonus ~= 0 then
        healAmount = healAmount + math.max(0, math.floor(healingFlatBonus))
    end

    healAmount = ApplyClassHealScalar(healer, healAmount)

    local healScalar = tonumber(BattleRhythmConfig.healScalar) or 1
    if healScalar ~= 1 then
        healAmount = math.floor(healAmount * healScalar)
    end

    return math.max(1, healAmount)
end

--- 使用治疗骰计算治疗量（5e风格）
---@param healer table 治疗者
---@param target table 目标
---@param healDice string 治疗骰表达式，如 "1d8+2"
---@return number 治疗量
function BattleSkill.CalculateHealDice(healer, target, healDice)
    if not target or (target.maxHp or 0) <= 0 then
        return 0
    end
    local BattleFormula = require("core.battle_formula")
    local Dice = require("core.dice")
    local diceScale = (BattleFormula.GetDiceScale and BattleFormula.GetDiceScale()) or 1
    local expr = (type(healDice) == "string" and healDice ~= "") and healDice or "1d8+1"
    local rolled = Dice.Roll(expr, { crit = false }) * diceScale
    local healAmount = ApplyUnifiedHealModifiers(healer, rolled)
    Logger.Log(string.format("[CalculateHealDice] %s 治疗 %s: dice=%s rolled=%d 最终=%d",
        healer and healer.name or "Unknown",
        target and target.name or "Unknown",
        expr,
        tonumber(rolled) or 0,
        healAmount))
    return healAmount
end

--- 触发伤害相关Buff
---@param attacker table 攻击者
---@param defender table 防御者
---@param damage number 伤害值
function BattleSkill.TriggerDamageBuffs(attacker, defender, damage)
    local BattleBuff = require("modules.battle_buff")
    local ON_ATTACK = 5
    local ON_RECEIVE_DAMAGE = 8
    
    -- 获取双方的Buff并触发效果
    local attackerBuffs = BattleBuff.GetAllBuffs(attacker)
    local defenderBuffs = BattleBuff.GetAllBuffs(defender)
    
    -- 触发攻击者攻击时Buff效果
    if attackerBuffs then
        for _, buff in ipairs(attackerBuffs) do
            if buff.effects then
                for _, effect in ipairs(buff.effects) do
                    if effect.timing == ON_ATTACK then
                        BattleBuff.ProcessBuffEffect(buff, attacker, ON_ATTACK)
                    end
                end
            end
        end
    end
    
    -- 触发防御者受击时Buff效果
    if defenderBuffs then
        for _, buff in ipairs(defenderBuffs) do
            if buff.effects then
                for _, effect in ipairs(buff.effects) do
                    if effect.timing == ON_RECEIVE_DAMAGE then
                        BattleBuff.ProcessBuffEffect(buff, defender, ON_RECEIVE_DAMAGE)
                    end
                end
            end
        end
    end
end

--- 从技能应用Buff
---@param caster table 施法者
---@param target table 目标
---@param buffId number Buff ID
---@param skill table 技能对象
function BattleSkill.ApplyBuffFromSkill(caster, target, buffId, skill, override)
    local BattleBuff = require("modules.battle_buff")
    local buffConfig = BattleSkill.LoadBuffConfig(buffId)
    if not buffConfig then
        Logger.LogWarning(string.format("[ApplyBuffFromSkill] 无法加载Buff配置: %d", buffId))
        return
    end

    if override then
        local merged = {}
        for k, v in pairs(buffConfig) do
            merged[k] = v
        end
        for k, v in pairs(override) do
            merged[k] = v
        end
        buffConfig = merged
    end

    local targetRuntime = target and target.passiveRuntime or nil
    local durationGuard = tonumber(targetRuntime and targetRuntime.clericShelterDebuffDurationDelta) or 0
    local durationGuardCharges = tonumber(targetRuntime and targetRuntime.clericShelterDebuffCharges) or 0
    if durationGuard ~= 0 and durationGuardCharges > 0
        and (buffConfig.mainType == E_BUFF_MAIN_TYPE.BAD or buffConfig.mainType == E_BUFF_MAIN_TYPE.CONTROL) then
        local adjustedDuration = math.max(0, math.floor(tonumber(buffConfig.duration) or 0) + math.floor(durationGuard))
        targetRuntime.clericShelterDebuffCharges = durationGuardCharges - 1
        if targetRuntime.clericShelterDebuffCharges <= 0 then
            targetRuntime.clericShelterDebuffCharges = nil
            targetRuntime.clericShelterDebuffDurationDelta = nil
        end
        if adjustedDuration <= 0 then
            return
        end
        buffConfig.duration = adjustedDuration
        buffConfig.maxDuration = math.max(adjustedDuration, math.floor(tonumber(buffConfig.maxDuration) or adjustedDuration))
    end

    BattleBuff.Add(caster, target, buffConfig)

    Logger.Log(string.format("[ApplyBuffFromSkill] %s 对 %s 施加Buff [%s]",
        caster.name or "Unknown",
        target.name or "Unknown",
        buffConfig.name or buffConfig.Name or "Unknown"))
end

--- 加载Buff配置
---@param buffId number Buff ID
---@return table|nil Buff配置
function BattleSkill.LoadBuffConfig(buffId)
    local id = tonumber(buffId) or 0
    local cacheKey = "buff_" .. tostring(id)
    
    -- 检查缓存
    if BattleSkill.buffConfigCache and BattleSkill.buffConfigCache[cacheKey] then
        return BattleSkill.buffConfigCache[cacheKey]
    end

    local success, result = pcall(require, "config.tables.buffs")
    if not success or type(result) ~= "table" then
        return nil
    end

    local buffConfig = type(result.Get) == "function" and result.Get(id) or result[id]
    if buffConfig then
        BattleSkill.buffConfigCache = BattleSkill.buffConfigCache or {}
        BattleSkill.buffConfigCache[cacheKey] = buffConfig
        return buffConfig
    end

    return nil
end

--- 检查技能释放条件
---@param hero table 英雄对象
---@param skill table 技能对象
---@return boolean 是否可以释放
function BattleSkill.CheckSkillCondition(hero, skill)
    if not hero or not skill then
        return false
    end

    -- 检查英雄状态
    if hero.isDead or not hero.isAlive then
        return false
    end

    -- 检查技能条件配置
    local conditions = skill.conditions or skill.config and skill.config.conditions
    if not conditions or #conditions == 0 then
        return true
    end

    for _, condition in ipairs(conditions) do
        if not BattleSkill.CheckSingleCondition(hero, skill, condition) then
            return false
        end
    end

    return true
end

--- 检查单个条件
---@param hero table 英雄对象
---@param skill table 技能对象
---@param condition table 条件配置
---@return boolean 条件是否满足
function BattleSkill.CheckSingleCondition(hero, skill, condition)
    if not condition then
        return true
    end

    local conditionType = condition.type or condition.conditionType

    if conditionType == E_SKILL_CONDITION.Round then
        -- 回合数条件
        local round = condition.round or condition.value or 0
        -- 获取当前回合数进行判断
        local BattleMain = require("modules.battle_main")
        local currentRound = BattleMain.GetCurrentRound and BattleMain.GetCurrentRound() or 0
        return currentRound >= round

    elseif conditionType == E_SKILL_CONDITION.EnemyRowCount then
        -- 敌方行数条件
        local count = condition.count or condition.value or 0
        -- 获取敌方行数进行判断
        local BattleFormation = require("modules.battle_formation")
        local enemyRowCount = BattleFormation.GetEnemyRowCount and BattleFormation.GetEnemyRowCount(hero) or 0
        return enemyRowCount >= count

    elseif conditionType == E_SKILL_CONDITION.FriendDiedNumLargerThan then
        -- 友方死亡数量条件
        local num = condition.num or condition.value or 0
        -- 获取友方死亡数量进行判断
        local BattleFormation = require("modules.battle_formation")
        local diedCount = BattleFormation.GetFriendDiedCount and BattleFormation.GetFriendDiedCount(hero) or 0
        return diedCount >= num

    else
        -- 自定义条件，尝试调用Lua脚本中的条件检查函数
        if skill.luaFile and skill.luaFile ~= "" then
            local skillLua = BattleSkill.LoadSkillLua(skill.skillId)
            if skillLua and skillLua.CheckCondition then
                return skillLua.CheckCondition(hero, skill, condition)
            end
        end
    end

    return true
end

--- 根据技能配置选择目标
---@param hero table 攻击者
---@param skill table 技能对象
---@return table 目标列表
local function ShuffleTargets(targets)
    local shuffled = {}
    for index, target in ipairs(targets or {}) do
        shuffled[index] = target
    end
    for i = #shuffled, 2, -1 do
        local j = math.random(1, i)
        shuffled[i], shuffled[j] = shuffled[j], shuffled[i]
    end
    return shuffled
end

local function DeepCopyTable(value)
    if type(value) ~= "table" then
        return value
    end
    local result = {}
    for key, item in pairs(value) do
        result[key] = DeepCopyTable(item)
    end
    return result
end

local function CollectAliveTargets(units, includeSelf, selfInstanceId)
    local targets = {}
    for _, unit in ipairs(units or {}) do
        if unit and unit.isAlive and not unit.isDead then
            if includeSelf or unit.instanceId ~= selfInstanceId then
                table.insert(targets, unit)
            end
        end
    end
    return targets
end

local function ReadTargetCount(targetsSelections)
    local tSConditions = targetsSelections and targetsSelections.tSConditions or nil
    local value = targetsSelections and (targetsSelections.count or targetsSelections.targetCount)
    if value == nil and tSConditions then
        value = tSConditions.Num or tSConditions.count or tSConditions.value
    end
    value = tonumber(value) or 1
    return math.max(1, math.floor(value))
end

local function NormalizeMeasureType(value)
    if type(value) == "number" then
        return value
    end
    if type(value) ~= "string" then
        return E_MEASURE_TYPE.NA
    end
    local normalized = string.lower(value)
    if normalized == "muti" or normalized == "multi" then
        return E_MEASURE_TYPE.Muti
    end
    if normalized == "aoe" then
        return E_MEASURE_TYPE.AOE
    end
    if normalized == "row" then
        return E_MEASURE_TYPE.Row
    end
    return E_MEASURE_TYPE.NA
end

local function ReadMeasureType(targetsSelections)
    local tSConditions = targetsSelections and targetsSelections.tSConditions or nil
    local raw = (targetsSelections and targetsSelections.measureType)
        or (tSConditions and tSConditions.measureType)
    return NormalizeMeasureType(raw)
end

function BattleSkill.IsMultiTargetSkill(skill)
    if not skill then
        return false
    end
    local targetsSelections = skill.targetsSelections
        or skill.config and skill.config.targetsSelections
        or skill.config and skill.config.runtimeData and skill.config.runtimeData.targetsSelections
    local rules = skill.rules
        or skill.config and skill.config.rules
        or skill.skillConfig and skill.skillConfig.rules
    if rules and rules.isAOE == true then
        return true
    end
    if not targetsSelections then
        return false
    end
    local measureType = ReadMeasureType(targetsSelections)
    if measureType == E_MEASURE_TYPE.AOE or measureType == E_MEASURE_TYPE.Muti then
        return true
    end
    return ReadTargetCount(targetsSelections) > 1
end

local function ReadWpTypeFilter(targetsSelections)
    local tSConditions = targetsSelections and targetsSelections.tSConditions or nil
    local filter = tSConditions and tSConditions.tSFilter or nil
    local wpType = (targetsSelections and (targetsSelections.wpType or targetsSelections.targetWpType))
        or (filter and filter.wpType)
    wpType = tonumber(wpType)
    if wpType and wpType >= 1 and wpType <= 6 then
        return math.floor(wpType)
    end
    return nil
end

local function ReadTargetRow(targetsSelections, battleFormation)
    local explicitRow = tonumber(targetsSelections and (targetsSelections.row or targetsSelections.targetRow))
    if explicitRow then
        explicitRow = math.floor(explicitRow)
        if explicitRow >= 1 and explicitRow <= 2 then
            return explicitRow
        end
    end

    local wpType = ReadWpTypeFilter(targetsSelections)
    if wpType and battleFormation and battleFormation.GetHeroRow then
        return battleFormation.GetHeroRow(wpType)
    end

    return nil
end

local function ShouldIgnoreFrontProtection(targetsSelections)
    if not targetsSelections then
        return false
    end
    return targetsSelections.ignoreFrontProtection == true
        or targetsSelections.ignoreFrontRow == true
        or targetsSelections.breakFrontProtection == true
end

local function ShouldPreferLowestHp(targetsSelections)
    if not targetsSelections then
        return false
    end
    return targetsSelections.preferLowestHp == true
        or targetsSelections.lowestHpFirst == true
        or targetsSelections.pickLowestHp == true
end

local function ShouldPreferAllyIfInjured(targetsSelections)
    if not targetsSelections then
        return false
    end
    return targetsSelections.preferAllyIfInjured == true
        or targetsSelections.dualHolyLight == true
end

local function ShouldPreferSelfAtHpBelow(hero, targetsSelections)
    if not hero or not targetsSelections or targetsSelections.preferSelfHpBelow == nil then
        return false
    end
    local maxHp = math.max(1, tonumber(hero.maxHp) or tonumber(hero.hp) or 1)
    local hp = math.max(0, tonumber(hero.hp) or maxHp)
    return (hp / maxHp) <= tonumber(targetsSelections.preferSelfHpBelow)
end

local function PickLowestHpInjuredAlly(hero)
    local ally = BattleSkill.SelectLowestHpAlly(hero)
    if not ally then
        return nil, 1, 0
    end
    local maxHp = math.max(1, tonumber(ally.maxHp) or tonumber(ally.hp) or 1)
    local hp = math.max(0, tonumber(ally.hp) or maxHp)
    local hpRatio = hp / maxHp
    return ally, hpRatio, math.max(0, 1 - hpRatio)
end

local function ShouldPreferDualHolyLightAlly(hero)
    local _, hpRatio, missingRatio = PickLowestHpInjuredAlly(hero)
    return hpRatio <= CLERIC_BASIC_HEAL_HP_RATIO or missingRatio >= CLERIC_BASIC_HEAL_MISSING_RATIO
end

local function SortTargetsByLowestHp(targets)
    local sorted = {}
    for index, target in ipairs(targets or {}) do
        sorted[index] = target
    end
    table.sort(sorted, function(a, b)
        local aRatio = (a and a.hp and a.maxHp and a.maxHp > 0) and (a.hp / a.maxHp) or 1
        local bRatio = (b and b.hp and b.maxHp and b.maxHp > 0) and (b.hp / b.maxHp) or 1
        if aRatio == bRatio then
            return (a.hp or 0) < (b.hp or 0)
        end
        return aRatio < bRatio
    end)
    return sorted
end

local function PickTopTargets(targets, count)
    local result = {}
    for i = 1, math.min(count or #targets, #targets) do
        table.insert(result, targets[i])
    end
    return result
end

local function BuildTargetSelection(overrides)
    local selection = DeepCopyTable(TargetsSelections_Default or {})
    selection.tSConditions = DeepCopyTable(selection.tSConditions or {})
    for key, value in pairs(overrides or {}) do
        selection[key] = value
    end
    return selection
end

local function NormalizeCastTargetValue(value)
    if type(value) == "number" then
        return value
    end
    if type(value) ~= "string" then
        return value
    end
    local normalized = string.lower(value)
    if normalized == "enemy" then
        return E_CAST_TARGET.Enemy
    elseif normalized == "self" then
        return E_CAST_TARGET.Self
    elseif normalized == "alias" or normalized == "ally" then
        return E_CAST_TARGET.Alias
    elseif normalized == "alliesexcludeself" then
        return E_CAST_TARGET.AlliesExcludeSelf
    elseif normalized == "aliaspos" then
        return E_CAST_TARGET.AliasPos
    elseif normalized == "enemypos" then
        return E_CAST_TARGET.EnemyPos
    elseif normalized == "everyone" then
        return E_CAST_TARGET.EveryOne
    elseif normalized == "everyoneexcludeself" then
        return E_CAST_TARGET.EveryOneExcludeSelf
    end
    return value
end

local function NormalizeTargetsSelection(selection)
    local copy = DeepCopyTable(selection or {})
    copy.castTarget = NormalizeCastTargetValue(copy.castTarget)
    copy.measureType = NormalizeMeasureType(copy.measureType)
    return copy
end

InferTargetsSelections = function(skillCfg, mergedConfig, finalSkillType)
    if mergedConfig and mergedConfig.targetsSelections then
        return NormalizeTargetsSelection(mergedConfig.targetsSelections)
    end
    local runtimeSelections = skillCfg and skillCfg.runtimeData and skillCfg.runtimeData.targetsSelections
    if runtimeSelections then
        return NormalizeTargetsSelection(runtimeSelections)
    end

    local name = (skillCfg and skillCfg.name) or (mergedConfig and mergedConfig.name) or ""
    local skillParam = (skillCfg and skillCfg.skillParam) or {}
    local inferredSkillId = tonumber((skillCfg and skillCfg.id) or (mergedConfig and mergedConfig.skillId) or 0) or 0
    local inferredTag = InferSpecialEffectTag(inferredSkillId, skillCfg, mergedConfig)

    if name == "斩杀" or name == "Cunning Strike" then
        return BuildTargetSelection({
            castTarget = E_CAST_TARGET.Enemy,
            preferLowestHp = true,
        })
    end
    if name == "双连斩" or name == "毒雾" then
        return BuildTargetSelection({
            castTarget = E_CAST_TARGET.Enemy,
            measureType = E_MEASURE_TYPE.Muti,
            count = skillParam[2] or 2,
        })
    end
    if name == "二连射" or name == "狩猎指引" then
        return BuildTargetSelection({
            castTarget = E_CAST_TARGET.Enemy,
            measureType = E_MEASURE_TYPE.Muti,
            count = 2,
            ignoreFrontProtection = true,
        })
    end
    if name == "收割"
        or name == "陨石术"
        or name == "烈焰风暴"
        or name == "暴风雪"
        or name == "雷暴术"
        or name == "雷暴"
        or name == "毒性爆发"
        or name == "毒爆" then
        return BuildTargetSelection({
            castTarget = E_CAST_TARGET.Enemy,
            measureType = E_MEASURE_TYPE.AOE,
            ignoreFrontProtection = true,
        })
    end

    if finalSkillType == E_SKILL_TYPE_ULTIMATE then
        return BuildTargetSelection({
            castTarget = E_CAST_TARGET.Enemy,
            measureType = E_MEASURE_TYPE.AOE,
            ignoreFrontProtection = true,
        })
    end

    return BuildTargetSelection({
        castTarget = E_CAST_TARGET.Enemy,
    })
end

local function SelectTargetByWpType(isLeft, targetsSelections)
    local BattleFormation = require("modules.battle_formation")
    local wpType = ReadWpTypeFilter(targetsSelections)
    if not wpType then
        return {}
    end

    local target = BattleFormation.FindHeroByCampAndPos(isLeft, wpType)
    if target and target.isAlive and not target.isDead then
        return { target }
    end
    return {}
end

function BattleSkill.SelectTarget(hero, skill)
    if not hero or not skill then
        return {}
    end

    local targets = {}
    local targetsSelections = skill.targetsSelections
        or skill.config and skill.config.targetsSelections
        or skill.config and skill.config.runtimeData and skill.config.runtimeData.targetsSelections

    if not targetsSelections then
        Logger.LogWarning("[BattleSkill.SelectTarget] No targetsSelections config for skill: " .. tostring(skill.skillId))
        return targets
    end

    local castTarget = NormalizeCastTargetValue(targetsSelections.castTarget) or E_CAST_TARGET.Enemy
    if BattleGrid.Position(hero) and BattleSkill.GetGridSkillRules(skill).gridMode == "self" then return { hero } end

    if ShouldPreferSelfAtHpBelow(hero, targetsSelections) then
        return { hero }
    end

    if ShouldPreferAllyIfInjured(targetsSelections) then
        if targetsSelections.dualHolyLight == true and not ShouldPreferDualHolyLightAlly(hero) then
            goto continue_select_target
        end
        local ally = BattleSkill.SelectLowestHpAlly(hero, skill)
        if ally then
            return { ally }
        end
    end

    ::continue_select_target::

    -- 根据目标类型选择目标
    if castTarget == E_CAST_TARGET.Self then
        -- 选择自己
        table.insert(targets, hero)

    elseif castTarget == E_CAST_TARGET.Enemy then
        -- 选择敌方
        targets = BattleSkill.SelectEnemyTargets(hero, skill, targetsSelections)

    elseif castTarget == E_CAST_TARGET.Alias then
        -- 选择友方（默认包含自己）
        targets = BattleSkill.SelectAllyTargets(hero, skill, targetsSelections, targetsSelections.includeSelf ~= false)

    elseif castTarget == E_CAST_TARGET.AlliesExcludeSelf then
        -- 选择友方（不含自己）
        targets = BattleSkill.SelectAllyTargets(hero, skill, targetsSelections, false)

    elseif castTarget == E_CAST_TARGET.AliasPos then
        targets = SelectTargetByWpType(hero.isLeft, targetsSelections)

    elseif castTarget == E_CAST_TARGET.EnemyPos then
        targets = SelectTargetByWpType(not hero.isLeft, targetsSelections)

    elseif castTarget == E_CAST_TARGET.EveryOne then
        -- 选择所有人
        targets = BattleSkill.SelectAllTargets(hero, skill, targetsSelections)

    elseif castTarget == E_CAST_TARGET.EveryOneExcludeSelf then
        -- 选择所有人（不含自己）
        targets = BattleSkill.SelectAllTargets(hero, skill, targetsSelections)
        -- 移除自己
        for i, target in ipairs(targets) do
            if target.instanceId == hero.instanceId then
                table.remove(targets, i)
                break
            end
        end

    else
        -- 其他目标类型，尝试使用Lua脚本中的目标选择
        if skill.luaFile and skill.luaFile ~= "" then
            local skillLua = BattleSkill.LoadSkillLua(skill.skillId)
            if skillLua and skillLua.SelectTarget then
                targets = skillLua.SelectTarget(hero, skill)
            end
        end
    end

    return BattleSkill.FilterGridTargets(hero, skill, targets)
end

local function AppendUniqueTarget(result, seen, target)
    if not target or target.isDead or not target.isAlive then
        return
    end
    if seen[target.instanceId] then
        return
    end
    seen[target.instanceId] = true
    table.insert(result, target)
end

function BattleSkill.ExpandAreaTargets(anchorTarget, options)
    if not anchorTarget then
        return {}
    end

    local BattleFormation = require("modules.battle_formation")
    local result = {}
    local seen = {}
    local includeRow = options == nil or options.includeRow ~= false
    local includeColumn = options and options.includeColumn == true

    AppendUniqueTarget(result, seen, anchorTarget)

    if BattleGrid.Position(anchorTarget) then
        local radius = options and (options.gridAdjacent and 1 or options.gridRadius) or 2
        if options and options.gridAdjacent then
            includeRow, includeColumn = true, true
        end
        for _, target in ipairs(BattleFormation.GetFriendTeam(anchorTarget) or {}) do
            if BattleGrid.InArea(anchorTarget, target, includeRow, includeColumn, radius) then
                AppendUniqueTarget(result, seen, target)
            end
        end
        return result
    end

    if includeRow then
        local row = BattleFormation.GetHeroRow(anchorTarget.wpType)
        for _, target in ipairs(BattleFormation.GetAliveHeroesByRow(anchorTarget.isLeft, row)) do
            AppendUniqueTarget(result, seen, target)
        end
    end

    if includeColumn then
        local column = BattleFormation.GetHeroColumn(anchorTarget.wpType)
        for _, target in ipairs(BattleFormation.GetAliveHeroesByColumn(anchorTarget.isLeft, column)) do
            AppendUniqueTarget(result, seen, target)
        end
    end

    return result
end

function BattleSkill.GetChainTargets(hero, firstTarget, hitCount)
    local BattleFormation = require("modules.battle_formation")
    local isMelee = BattleFormation.IsMeleeHero and BattleFormation.IsMeleeHero(hero)
    local enemies = (isMelee and BattleGrid.EnemyTargets(hero, false)) or BattleFormation.GetEnemyTeam(hero) or {}
    local result = {}
    local seen = {}

    local resolvedFirstTarget = firstTarget
    if isMelee and BattleFormation.GetSelectableEnemyHeroes then
        -- Melee chain: first target must be in front row pool if any front enemies alive.
        local frontPool = BattleFormation.GetSelectableEnemyHeroes(hero, false) or {}
        local frontSet = {}
        for _, e in ipairs(frontPool) do
            if e and e.instanceId then
                frontSet[e.instanceId] = true
            end
        end
        if resolvedFirstTarget and not frontSet[resolvedFirstTarget.instanceId] then
            resolvedFirstTarget = nil
        end
        if not resolvedFirstTarget then
            resolvedFirstTarget = frontPool[1]
        end
    end

    AppendUniqueTarget(result, seen, resolvedFirstTarget)

    local candidates = {}
    for _, enemy in ipairs(enemies) do
        if enemy and enemy.isAlive and not enemy.isDead and not seen[enemy.instanceId] then
            table.insert(candidates, enemy)
        end
    end

    local shuffled = ShuffleTargets(candidates)
    for _, enemy in ipairs(shuffled) do
        if #result >= hitCount then
            break
        end
        AppendUniqueTarget(result, seen, enemy)
    end

    return result
end

--- 选择敌方目标
---@param hero table 攻击者
---@param skill table 技能对象
---@param targetsSelections table 目标选择配置
---@return table 目标列表
local function IgnoresFrontProtection(hero, skill, targetsSelections)
    local BuildPassiveCommon = require("skills.build_passive_common")
    local skillId = tonumber(skill and (skill.skillId or skill.id)) or 0
    return ShouldIgnoreFrontProtection(targetsSelections)
        or FeatModHelper.HasFlag(hero, skillId, "ignoreFrontProtection")
        or BuildPassiveCommon.ShouldIgnoreFrontProtection(hero, skill)
end

function BattleSkill.GetGridSkillRules(skill)
    if type(skill) == "table" then skill = skill.skillId or skill.id end
    local definition = skill and BattleSkill.GetSkillConfig(skill)
    return definition and definition.rules or {}
end

function BattleSkill.DescribeGridAttack(hero, skill)
    local rules = BattleSkill.GetGridSkillRules(skill)
    if rules.gridMode == "attack" then
        return rules.gridRange
    end
    return rules.gridAllyRange
end

function BattleSkill.GetGridMovementBudget(hero)
    local movement = 2 + FeatModHelper.GetClassMod(hero, "gridMovementBonus", 0)
    return BattleSkillStatus.HasSlow(hero) and math.max(1, math.floor(movement / 2)) or movement
end

local function GridMovementLimit(hero, limit)
    return math.min(limit, BattleSkill.GetGridMovementBudget(hero))
end

function BattleSkill.GetGridBasicAttackCount(hero)
    return FeatModHelper.GetClassMod(hero, "gridBasicAttackBonus", 0) > 0 and 2 or 1
end

function BattleSkill.GetGridAttackRollMode(hero, skill, originalMode)
    local mode = originalMode or "normal"
    local range = BattleSkill.GetGridSkillRules(skill).gridRange
    if not range or range <= 1 or not BattleGrid.Position(hero) then return mode end
    local BattleBuff = require("modules.battle_buff")
    for _, enemy in ipairs(BattleGrid.EnemyTargets(hero, false, 1)) do
        if not BattleBuff.IsHeroUnderControl(enemy) then
            return mode == "adv" and "normal" or "disadv"
        end
    end
    return mode
end

function BattleSkill.GetGridEnemyTargets(hero, skill, targetsSelections)
    if not BattleGrid.Position(hero) then return nil end
    local selection = targetsSelections or (skill and skill.targetsSelections) or {}
    local rules = BattleSkill.GetGridSkillRules(skill)
    local targets = BattleGrid.EnemyTargets(hero, IgnoresFrontProtection(hero, skill, selection), rules.gridRange)
    if rules.gridMove then
        local BattleFormation = require("modules.battle_formation")
        local seen = {}
        for _, target in ipairs(targets) do seen[target.instanceId] = true end
        for _, enemy in ipairs(BattleFormation.GetEnemyTeam(hero) or {}) do
            if not seen[enemy.instanceId] and BattleGrid.Approach(hero, enemy, GridMovementLimit(hero, rules.gridMove)) then
                targets[#targets + 1] = enemy
            end
        end
    end
    return targets
end

function BattleSkill.GetGridAreaRadius(hero, skill)
    local rules = BattleSkill.GetGridSkillRules(skill)
    if rules.gridArea ~= "cross" then return 2 end
    return 2 + math.max(0, math.floor(tonumber(FeatModHelper.GetSkillMod(hero, skill.skillId, "aoeRadiusDelta", 0)) or 0))
        + math.max(0, math.floor(tonumber(FeatModHelper.GetClassMod(hero, "aoeRadiusDelta", 0)) or 0))
end

local function SelectGridAreaAnchor(hero, skill, candidates)
    local shape = BattleSkill.GetGridSkillRules(skill).gridArea
    if not shape or #candidates == 0 then return nil end
    local best, bestScore
    local radius = BattleSkill.GetGridAreaRadius(hero, skill)
    for _, target in ipairs(candidates) do
        local area = BattleSkill.ExpandAreaTargets(target, { includeRow = true, includeColumn = shape == "cross", gridRadius = radius })
        local score = #area
        if shape == "row" then
            for _, ally in ipairs(area) do
                if ally.hp < ally.maxHp then score = score + 1 end
            end
        end
        if not bestScore or score > bestScore then
            best, bestScore = target, score
        end
    end
    return best
end

function BattleSkill.CanGridAid(hero, ally, skill)
    if not BattleGrid.Position(hero) then return true end
    if not ally or not ally.isAlive or ally.isDead or hero.isLeft ~= ally.isLeft then return false end
    local range = BattleSkill.GetGridSkillRules(skill).gridAllyRange
    return not range or BattleGrid.CanReach(hero, ally, range, true) == true
end

function BattleSkill.FilterGridTargets(hero, skill, targets, origin, range, allowSelfRef)
    if not BattleGrid.Position(hero) then return targets end
    local filtered = {}
    local mode = BattleSkill.GetGridSkillRules(skill).gridMode
    if mode == "passive" then return filtered end
    local enemies = {}
    if not origin and mode ~= "self" and mode ~= "ally" then
        for _, target in ipairs(BattleSkill.GetGridEnemyTargets(hero, skill)) do
            enemies[target.instanceId] = true
        end
    end
    for _, target in ipairs(targets or {}) do
        if target.isLeft == hero.isLeft then
            local allowed = (target == hero and allowSelfRef) or (mode ~= "attack" and (mode ~= "self" or target == hero))
            if allowed and BattleSkill.CanGridAid(hero, target, skill) then filtered[#filtered + 1] = target end
        elseif mode ~= "self" and mode ~= "ally" and target.isAlive and not target.isDead
            and (enemies[target.instanceId] or (origin and BattleGrid.CanReach(origin, target, range or 1, true))) then
            filtered[#filtered + 1] = target
        end
    end
    return filtered
end

function BattleSkill.CanBasicAttackTarget(hero, target, sourceSkill, origin)
    if not hero or not target then return false end
    if not BattleGrid.Position(hero) then return true end
    if hero.isLeft == target.isLeft then return false end
    return #BattleSkill.FilterGridTargets(hero, sourceSkill or GetNormalSkill(hero), { target }, origin) > 0
end

function BattleSkill.MoveForGridAttack(hero, target, skill)
    if not BattleGrid.Position(hero) then return true end
    if BattleGrid.CanReach(hero, target, 1, false) then return true end
    local limit = BattleSkill.GetGridSkillRules(skill).gridMove
    local move = limit and BattleGrid.Approach(hero, target, GridMovementLimit(hero, limit), true)
    if not move then return false end
    move.heroId = hero.instanceId
    move.heroName = hero.name
    BattleEvent.Publish("GridUnitMoved", move)
    return true
end

function BattleSkill.MoveIntoBasicAttackRange(hero)
    if not BattleGrid.Position(hero) then return nil end
    local skill = GetNormalSkill(hero)
    local moveLimit = BattleSkill.GetGridMovementBudget(hero)
    return BattleGrid.MoveTowardEnemy(hero, BattleSkill.GetGridSkillRules(skill).gridRange,
        IgnoresFrontProtection(hero, skill, (skill and skill.targetsSelections) or {}), moveLimit)
end

function BattleSkill.SelectEnemyTargets(hero, skill, targetsSelections)
    local BattleFormation = require("modules.battle_formation")
    local BuildPassiveCommon = require("skills.build_passive_common")
    local SkillRuntimeConfig = require("config.tables.skill_runtime")
    local ignoreFrontProtection = IgnoresFrontProtection(hero, skill, targetsSelections)
    local gridTargets = BattleSkill.GetGridEnemyTargets(hero, skill, targetsSelections)
    local measureType = ReadMeasureType(targetsSelections)
    local requestedCount = ReadTargetCount(targetsSelections)
    local candidates = CollectAliveTargets(
        gridTargets
            or BattleFormation.GetSelectableEnemyHeroes and BattleFormation.GetSelectableEnemyHeroes(hero, ignoreFrontProtection)
            or BattleFormation.GetEnemyTeam(hero)
            or {},
        true,
        nil
    )

    if #candidates == 0 then
        return {}
    end

    local wpTypeFilter = ReadWpTypeFilter(targetsSelections)
    if wpTypeFilter then
        local filtered = {}
        for _, enemy in ipairs(candidates) do
            if enemy.wpType == wpTypeFilter then
                table.insert(filtered, enemy)
            end
        end
        candidates = filtered
    end

    local targetRow = ReadTargetRow(targetsSelections, BattleFormation)
    if measureType == E_MEASURE_TYPE.Row or targetRow then
        local row = targetRow
        if not row and wpTypeFilter and BattleFormation.GetHeroRow then
            row = BattleFormation.GetHeroRow(wpTypeFilter)
        end
        if row then
            local filtered = {}
            for _, enemy in ipairs(candidates) do
                local behind = BattleGrid.IsBehindFrontline(enemy)
                if (behind ~= nil and (behind and 2 or 1) == row)
                    or (behind == nil and BattleFormation.GetHeroRow(enemy.wpType) == row) then
                    table.insert(filtered, enemy)
                end
            end
            return filtered
        end
    end

    local anchor = gridTargets and SelectGridAreaAnchor(hero, skill, candidates)
    if anchor then return { anchor } end

    if measureType == E_MEASURE_TYPE.AOE or (gridTargets and BattleSkill.GetGridSkillRules(skill).gridAllEnemies) then
        return candidates
    end

    if requestedCount <= 1 and measureType ~= E_MEASURE_TYPE.Muti then
        if BuildPassiveCommon.HasSkill(hero, SkillRuntimeConfig.Ids.ranger_hunter_mark) then
            local RangerBuildPassives = require("skills.ranger_build_passives")
            for _, enemy in ipairs(candidates) do
                if RangerBuildPassives.IsTargetMarkedBy(hero, enemy) then
                    return { enemy }
                end
            end
        end
    end

    if ShouldPreferLowestHp(targetsSelections) then
        local sorted = SortTargetsByLowestHp(candidates)
        return PickTopTargets(sorted, requestedCount)
    end

    if measureType == E_MEASURE_TYPE.Muti or requestedCount > 1 then
        local shuffled = ShuffleTargets(candidates)
        return PickTopTargets(shuffled, requestedCount)
    end

    return { candidates[gridTargets and 1 or math.random(1, #candidates)] }
end

--- 选择友方目标
---@param hero table 攻击者
---@param skill table 技能对象
---@param targetsSelections table 目标选择配置
---@param includeSelf boolean 是否包含自己
---@return table 目标列表
function BattleSkill.SelectAllyTargets(hero, skill, targetsSelections, includeSelf)
    local BattleFormation = require("modules.battle_formation")
    local requestedCount = ReadTargetCount(targetsSelections)
    local measureType = ReadMeasureType(targetsSelections)
    local targets = CollectAliveTargets(BattleFormation.GetFriendTeam(hero) or {}, includeSelf, hero.instanceId)

    if BattleGrid.Position(hero) then
        local reachable = {}
        for _, ally in ipairs(targets) do
            if BattleSkill.CanGridAid(hero, ally, skill) then reachable[#reachable + 1] = ally end
        end
        local anchor = SelectGridAreaAnchor(hero, skill, reachable)
        if anchor then return { anchor } end
        targets = reachable
    end

    if measureType == E_MEASURE_TYPE.AOE then
        return targets
    end

    if ShouldPreferLowestHp(targetsSelections) then
        local sorted = SortTargetsByLowestHp(targets)
        return PickTopTargets(sorted, requestedCount)
    end

    if requestedCount >= #targets then
        return targets
    end

    if measureType == E_MEASURE_TYPE.Muti or requestedCount > 1 then
        local shuffled = ShuffleTargets(targets)
        return PickTopTargets(shuffled, requestedCount)
    end

    if #targets > 0 then
        return { targets[1] }
    end
    return {}
end

--- 选择所有目标
---@param hero table 攻击者
---@param skill table 技能对象
---@param targetsSelections table 目标选择配置
---@return table 目标列表
function BattleSkill.SelectAllTargets(hero, skill, targetsSelections)
    local BattleFormation = require("modules.battle_formation")
    return CollectAliveTargets(BattleFormation.GetAllAliveHeroes and BattleFormation.GetAllAliveHeroes() or {}, true, nil)
end

--- 获取技能配置
---@param skillId number 技能ID
---@return table 技能配置
function BattleSkill.GetSkillConfig(skillId)
    if BattleSkill.skillConfigCache[skillId] then
        return BattleSkill.skillConfigCache[skillId]
    end

    local config = SkillConfig.GetSkillConfig(skillId) or {}

    BattleSkill.skillConfigCache[skillId] = config
    return config
end

--- 从文件加载技能配置
---@param skillId number 技能ID
---@return table 技能配置
function BattleSkill.LoadSkillConfigFromFile(skillId)
    -- TODO: 实现从配置文件加载
    -- 示例：从CSV或JSON文件加载
    return {}
end

--- 加载技能Lua脚本
---@param skillId number 技能ID
---@return table Lua脚本模块
function BattleSkill.LoadSkillLua(skillId)
    -- 确保模块已初始化
    BattleSkill.InitModule()
    
    if BattleSkill.skillLuaCache[skillId] then
        return BattleSkill.skillLuaCache[skillId]
    end

    local skillDef = SkillConfig.GetSkillConfig(skillId)
    local luaPath = skillDef and skillDef.luaFile or nil
    if not luaPath or luaPath == "" then
        -- 技能 1001 是普通攻击，没有Lua脚本是正常的，不显示警告
        if skillId ~= 1001 then
            Logger.Log("[BattleSkill.LoadSkillLua] 技能 " .. tostring(skillId) .. " 没有配置Lua脚本，使用默认普通攻击")
        end
        return nil
    end

    -- 移除.lua后缀（如果有）
    local luaFile = string.gsub(luaPath, "%.lua$", "")
    
    Logger.Log("[BattleSkill.LoadSkillLua] 尝试加载技能Lua: " .. luaFile)

    -- 尝试加载技能Lua脚本
    local success, skillModule = pcall(require, luaFile)
    if not success then
        Logger.LogWarning("[BattleSkill.LoadSkillLua] 加载技能Lua失败: " .. luaFile .. ", 错误: " .. tostring(skillModule))
        -- 失败时返回nil，让调用者执行默认攻击
        return nil
    end

    -- 兼容仅定义全局变量、不显式 return 的技能文件
    if type(skillModule) == "boolean" then
        local loadedSkillId = string.match(luaFile, "skill_(%d+)$")
        if not loadedSkillId then
            Logger.LogWarning("[BattleSkill.LoadSkillLua] 无法从路径提取技能ID: " .. luaFile)
            return nil
        end
        local globalVarName = "skill_" .. loadedSkillId
        skillModule = _G[globalVarName]
        if not skillModule then
            Logger.LogWarning("[BattleSkill.LoadSkillLua] 无法从全局变量获取技能数据: " .. globalVarName)
            return nil
        end
    end

    Logger.Log("[BattleSkill.LoadSkillLua] 成功加载技能Lua: " .. luaFile)
    BattleSkill.skillLuaCache[skillId] = skillModule
    return skillModule
end

--- 触发技能释放事件
---@param hero table 攻击者
---@param skill table 技能对象
---@param targets table 目标列表
function BattleSkill.TriggerSkillCastEvent(hero, skill, targets)
    -- 触发可视化技能释放开始事件
    BattleEvent.Publish(BattleVisualEvents.SKILL_CAST_STARTED,
        BattleVisualEvents.BuildSkillCastEvent(BattleVisualEvents.SKILL_CAST_STARTED, hero, skill, targets))
end

--- 获取英雄的所有技能
---@param hero table 英雄对象
---@return table 技能列表
function BattleSkill.GetHeroSkills(hero)
    if not hero or not hero.skills then
        return {}
    end
    return hero.skills
end

--- 获取指定类型的技能
---@param hero table 英雄对象
---@param skillType number 技能类型
---@return table 技能列表
function BattleSkill.GetSkillsByType(hero, skillType)
    local skills = {}
    if not hero or not hero.skills then
        return skills
    end

    for _, skill in ipairs(hero.skills) do
        if skill.skillType == skillType then
            table.insert(skills, skill)
        end
    end

    return skills
end

--- 重置所有技能冷却
---@param hero table 英雄对象
function BattleSkill.ResetAllCoolDowns(hero)
    if not hero or not hero.skillData or not hero.skillData.coolDowns then
        return
    end

    for skillId, _ in pairs(hero.skillData.coolDowns) do
        BattleSkill.SetSkillCurCoolDown(hero, skillId, 0)
    end

    Logger.Log("[BattleSkill.ResetAllCoolDowns] Reset all cooldowns for hero: " .. tostring(hero.name))
end

--- 检查技能是否在冷却中
---@param hero table 英雄对象
---@param skillId number 技能ID
---@return boolean 是否在冷却中
function BattleSkill.IsSkillInCoolDown(hero, skillId)
    local cd = BattleSkill.GetSkillCurCoolDown(hero, skillId)
    return cd > 0
end

--- 获取技能冷却进度（0-1）
---@param hero table 英雄对象
---@param skillId number 技能ID
---@return number 冷却进度，0表示无冷却，1表示满冷却
function BattleSkill.GetSkillCoolDownProgress(hero, skillId)
    local skill = hero.skillData and hero.skillData.skillInstances and hero.skillData.skillInstances[skillId]
    if not skill or skill.maxCoolDown <= 0 then
        return 0
    end

    local curCd = BattleSkill.GetSkillCurCoolDown(hero, skillId)
    return curCd / skill.maxCoolDown
end

--- 清理模块
function BattleSkill.OnFinal()
    Logger.Log("[BattleSkill.OnFinal] 技能模块清理")
    BattleSkill.skillConfigCache = {}
    BattleSkill.skillLuaCache = {}
    BattleSkill.skillInstanceIdCounter = 0
end

-- ============================================================================
-- 特殊效果处理系统（支持9大流派技能）
-- ============================================================================

--- 处理连击效果（S1 连击流）
---@param hero table 攻击者
---@param targets table 目标列表
---@param skill table 技能对象
---@return number 额外攻击次数
function BattleSkill.ProcessComboEffect(hero, targets, skill)
    if not skill or not skill.skillParam then return 0 end
    
    local comboRate = skill.skillParam[2] or 0  -- 连击概率（万分比）
    if comboRate <= 0 then return 0 end

    local classId = GetClassId(hero)
    if classId == 3 then
        comboRate = math.floor(comboRate * 1.15)
    end

    local BattlePassiveSkill = require("modules.battle_passive_skill")
    local comboMasterMinRate = BattlePassiveSkill.GetPassiveValue(hero, "comboMasterMinRate", 0)
    if comboMasterMinRate > 0 then
        comboRate = math.max(comboRate, comboMasterMinRate)
    end
    
    local roll = math.random(1, 10000)
    if roll <= comboRate then
        local pct = math.floor((tonumber(comboRate) or 0) / 100)
        Logger.Log(string.format("[ProcessComboEffect] %s 触发连击！概率: %d%%",
            hero.name or "Unknown", pct))
        return 1
    end
    
    return 0
end

function BattleSkill.GetPassiveAdjustedChance(hero, baseChance, passiveKey)
    local BattlePassiveSkill = require("modules.battle_passive_skill")
    local bonusChance = BattlePassiveSkill.GetPassiveValue(hero, passiveKey, 0)
    local finalChance = baseChance + bonusChance
    if finalChance < 0 then
        return 0
    end
    if finalChance > 10000 then
        return 10000
    end
    return finalChance
end

--- 选择血量最低的敌人（用于斩杀/收割）
---@param hero table 英雄对象
---@return table|nil 目标
function BattleSkill.SelectLowestHpEnemy(hero, skill)
    return BattleSkillTargetHelper.SelectLowestHpEnemy(hero, BattleSkill.GetGridEnemyTargets(hero, skill))
end

--- 选择随机存活敌人（用于连击风暴等）
---@param hero table 英雄对象
---@param count number 数量
---@return table 目标列表
function BattleSkill.SelectRandomAliveEnemies(hero, count, skill)
    return BattleSkillTargetHelper.SelectRandomAliveEnemies(hero, count, BattleSkill.GetGridEnemyTargets(hero, skill))
end

--- 处理中毒效果（T1 毒爆流）
---@param target table 目标
---@param layers number 中毒层数
function BattleSkill.ApplyPoison(target, layers, caster)
    return BattleSkillStatus.ApplyPoison(target, layers, caster)
end

--- 处理感染效果（中毒自动加深）
---@param target table 目标
function BattleSkill.ProcessInfectEffect(target)
    return BattleSkillStatus.ProcessInfectEffect(target)
end

--- 判断是否为友方
---@param hero table 英雄
---@param target table 目标
---@return boolean 是否为友方
function BattleSkill.IsAlly(hero, target)
    return BattleSkillTargetHelper.IsAlly(hero, target)
end

function BattleSkill.SelectLowestHpAlly(hero, skill)
    return BattleSkillTargetHelper.SelectLowestHpAlly(hero, function(ally)
        return BattleSkill.CanGridAid(hero, ally, skill)
    end)
end

--- 处理多目标攻击（双连斩、毒雾、连锁闪电等）
---@param hero table 攻击者
---@param skill table 技能对象
---@return table 目标列表
function BattleSkill.SelectMultiTargets(hero, skill)
    if not skill or not skill.skillParam then 
        return {} 
    end
    
    local targetCount = skill.skillParam[2] or 1
    
    if targetCount <= 1 then
        -- 单目标，选择默认目标
        local defaultTarget = BattleSkill.SelectTarget(hero, skill)
        return defaultTarget or {}
    end
    
    -- 多目标：随机选择存活的敌人（走转发，monkey-patch 仍生效）
    return BattleSkill.SelectRandomAliveEnemies(hero, targetCount, skill)
end

--- 处理全场攻击（收割、陨石术、暴风雪、雷暴术、圣光普照等）
---@param hero table 攻击者
---@param skill table 技能对象
---@return table 所有存活敌人
function BattleSkill.SelectAllAliveTargets(hero, skill)
    return BattleSkill.GetGridEnemyTargets(hero, skill) or BattleSkillTargetHelper.SelectAllAliveTargets(hero)
end

function BattleSkill.ApplyBurn(target, stacks, turns, caster)
    return BattleSkillStatus.ApplyBurn(target, stacks, turns, caster)
end

function BattleSkill.ApplyFreeze(target, turns, slowPct, caster)
    return BattleSkillStatus.ApplyFreeze(target, turns, slowPct, caster)
end

-- 复活 & 回合起始钩子委托 battle_skill_turn_hooks.lua。
function BattleSkill.ReviveLatestDeadAlly(hero, optsOrPct)
    return BattleSkillTurnHooks.ReviveLatestDeadAlly(hero, optsOrPct)
end

function BattleSkill.ProcessTurnStartStatus(hero)
    return BattleSkillTurnHooks.ProcessTurnStartStatus(hero)
end

return BattleSkill
