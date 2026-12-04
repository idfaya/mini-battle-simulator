local Runtime = require("runtime.browser_battle_runtime")
local Grid = require("modules.battle_grid")
local Skill = require("modules.battle_skill")
local Formation = require("modules.battle_formation")
local SkillsTable = require("config.tables.skills")
local HeroData = require("config.hero_data")
local EnemyData = require("config.enemy_data")

local definitions = SkillsTable.GetAllSkills()
local skillsByClass = {}
for _, entry in ipairs(definitions) do
    local skills = skillsByClass[entry.classId] or {}
    skillsByClass[entry.classId] = skills
    skills[#skills + 1] = { skillId = entry.id, skillType = entry.skillType, level = 3 }
end

local function hero(classId, slot)
    local unit = HeroData.ConvertToHeroData(HeroData.GetRepresentativeHeroId(classId), 5, 5)
    unit.skillsConfig = skillsByClass[classId]
    unit.wpType = slot
    return unit
end

local function enemy(id, slot)
    local unit = EnemyData.ConvertToHeroData(id)
    unit.wpType = slot
    return unit
end

local function start(left, right, leftPoints, rightPoints, walls, side)
    return Runtime.init({
        teamLeft = left, teamRight = right,
        battleGrid = { walls = walls, left = leftPoints, right = rightPoints, entrySide = side },
        seedArray = { 101001, 362436069, 521288629, 88675123 },
    })
end

local counts = { attack = 0, ally = 0, self = 0, passive = 0 }
for _, entry in ipairs(definitions) do
    local id, mode = entry.id, entry.rules.gridMode
    local clue = tostring(id) .. " " .. entry.name
    assert(counts[mode], "Missing grid target profile for " .. clue)
    counts[mode] = counts[mode] + 1
    local scene = start({ hero(entry.classId, 1), hero(2, 4) },
        { enemy(910003, 1), enemy(910008, 4) },
        { { x = 2, y = 2 }, { x = 2, y = 3 } },
        { { x = 3, y = 2 }, { x = 5, y = 2 } },
        { { x = 4, y = 2 } })
    local left, right = Formation.GetTeams()
    local actor, ally = left[1], left[2]
    local skill = assert(actor.skillData.skillInstances[id], "Missing runtime instance for " .. clue)

    if mode == "passive" then
        assert(skill.skillType == E_SKILL_TYPE_PASSIVE, "Passive profile disagrees with runtime kind for " .. clue)
        assert(Skill.DescribeGridAttack(actor, skill) == nil, "Passive should not show cast range for " .. clue)
    else
        assert(skill.skillType ~= E_SKILL_TYPE_PASSIVE and Skill.LoadSkillLua(id), "Missing active script for " .. clue)
        actor.hp = math.max(1, math.floor(actor.maxHp * 0.5))
        ally.hp = 1
        local targets = assert(Skill.SelectTarget(actor, skill))
        assert(#targets > 0, "No valid target for " .. clue)
        for _, target in ipairs(targets) do
            if mode == "attack" then
                assert(target == right[1], "Attack picked a friendly or obscured unit for " .. clue)
            elseif mode == "self" then
                assert(target == actor, "Self skill targeted another unit for " .. clue)
            else
                assert(target.isLeft and Grid.CanReach(actor, target, entry.rules.gridAllyRange, true),
                    "Support selected an unreachable target for " .. clue)
            end
        end
        local blockedHp = right[2].hp
        local ok = Skill.CastSkillInSeqWithResult(actor, nil, id, { resolvedTargets = targets })
        assert(ok, "Could not execute " .. clue)
        assert(right[2].hp == blockedHp, "Damage passed through terrain for " .. clue)
        if mode == "attack" or mode == "ally" then
            assert(type(Skill.DescribeGridAttack(actor, skill)) == "number", "Missing inspected range for " .. clue)
        end
    end
    assert(#scene.leftTeam == 2 and #scene.rightTeam == 2)
end

local monkPlayer = hero(3, 1)
local blockedEnemy = enemy(910003, 1)
start({ monkPlayer }, { blockedEnemy },
    { { x = 2, y = 2 } }, { { x = 5, y = 2 } }, {})
local left, right = Formation.GetTeams()
local monk, target = left[1], right[1]
local shadowStep = monk.skillData.skillInstances[80003014]
assert(Skill.GetGridEnemyTargets(monk, shadowStep)[1] == target, "Shadow Step can reach an enemy three squares away")
assert(Skill.CastSkillInSeqWithResult(monk, target, 80003014))
assert(Grid.Position(monk).x == 4 and Grid.Position(monk).y == 2, "Shadow Step updates the monk's actual position")

start({ hero(3, 1) }, { enemy(910003, 1) },
    { { x = 2, y = 2 } }, { { x = 5, y = 2 } }, { { x = 3, y = 2 } })
left, right = Formation.GetTeams()
monk = left[1]
assert(#Skill.GetGridEnemyTargets(monk, monk.skillData.skillInstances[80003014]) == 0, "Shadow Step cannot cross a wall")

local clericSkills = require("skills.cleric_build_passives")
start({ hero(6, 1), hero(2, 2), hero(4, 4) }, { enemy(910003, 1) },
    { { x = 2, y = 2 }, { x = 2, y = 4 }, { x = 3, y = 2 } }, { { x = 5, y = 4 } }, {})
left, right = Formation.GetTeams()
local cleric, front, paladin = left[1], left[2], left[3]
local bless = cleric.skillData.skillInstances[80006015]
assert(clericSkills.ActivateSanctuary(cleric, bless, { front }) == 1)
assert(clericSkills.GetAuraSaveBonus(front) > 0 and clericSkills.GetAuraSaveBonus(paladin) == 0)
assert(Grid.Approach(front, right[1], 2, true), "A blessed unit can leave the affected row")
assert(clericSkills.GetAuraSaveBonus(front) > 0, "The blessing stays with the unit after it moves")
assert(clericSkills.GetAuraSaveBonus(paladin) == 0, "Other units do not inherit blessings by moving")

start({ hero(7, 1) }, { enemy(910003, 1), enemy(910008, 4) },
    { { x = 2, y = 2 } }, { { x = 3, y = 2 }, { x = 6, y = 2 } }, { { x = 4, y = 2 } })
left, right = Formation.GetTeams()
local sorcerer = left[1]
sorcerer.buildState = { skillMods = { [80007001] = { projectileCountDelta = 2 } } }
local bolt = sorcerer.skillData.skillInstances[80007001]
local hits = 0
for _, frame in ipairs(Skill.LoadSkillLua(80007001).BuildTimeline(sorcerer, { right[1] }, bolt)) do
    if frame.op == "damage" then
        hits = hits + 1
        assert(frame.target == right[1], "Extra Fire Bolt projectiles cannot select the enemy behind a wall")
    end
end
assert(hits == 3, "Unused extra projectiles can fall back on the legal first target")

start({ hero(6, 1), hero(2, 4) }, { enemy(910003, 1) },
    { { x = 2, y = 2 }, { x = 5, y = 2 } }, { { x = 6, y = 3 } }, { { x = 4, y = 2 } })
left = Formation.GetTeams()
cleric = left[1]
local healingWord = cleric.skillData.skillInstances[80006012]
assert(not Skill.CanGridAid(cleric, left[2], healingWord), "A direct heal cannot pass through a wall")
assert(not Skill.CastSkillInSeqWithResult(cleric, left[2], 80006012), "Manual targets follow the same support rules")

local monsters = EnemyData.GetAllEnemyIds()
for _, id in ipairs(monsters) do
    local data = enemy(id, 1)
    start({ hero(2, 1) }, { data }, { { x = 2, y = 2 } }, { { x = 6, y = 2 } }, { { x = 4, y = 2 } })
    left, right = Formation.GetTeams()
    for _, instance in pairs(right[1].skillData.skillInstances) do
        assert(Skill.GetGridSkillRules(instance).gridMode, "Missing enemy grid skill profile: " .. id .. "/" .. instance.skillId)
    end
    for _ = 1, 24 do Runtime.tick(80) end
end

print(string.format("grid catalog: %d active casts, %d passive profiles, %d monster templates",
    counts.attack + counts.ally + counts.self, counts.passive, #monsters))
