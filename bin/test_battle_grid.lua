local Grid = require("modules.battle_grid")

local function unit(id, melee)
    return { instanceId = id, melee = melee, isAlive = true, hp = 10 }
end

local attacker, ally, enemy = unit(1, false), unit(2, true), unit(3, true)
local formation = {
    GetTeams = function() return { attacker, ally }, { enemy } end,
    GetAllHeroes = function() return { attacker, ally, enemy } end,
    GetEnemyTeam = function() return { enemy } end,
    IsMeleeHero = function(hero) return hero.melee end,
}

local function deploy(walls, enemyX)
    Grid.Init({
        walls = walls,
        left = { { x = 2, y = 3 }, { x = 3, y = 3 } },
        right = { { x = enemyX, y = 3 } },
    }, formation)
end

deploy({}, 6)
assert(#Grid.EnemyTargets(attacker, false) == 0, "a living ally blocks direct fire")
assert(Grid.EnemyTargets(attacker, true)[1] == enemy, "ignoring units opens the shot")
ally.isAlive = false
assert(Grid.EnemyTargets(attacker, false)[1] == enemy, "a defeated ally no longer blocks the shot")

deploy({ { x = 4, y = 3 }, { x = 4, y = 4 } }, 6)
assert(#Grid.EnemyTargets(attacker, true) == 0, "terrain cannot be bypassed by ignoring units")
local move = assert(Grid.MoveTowardEnemy(attacker), "an alternate path around the wall exists")
assert(#move.path <= 2, "one action cannot move more than two cells")
assert(move.to.y == 2, "the unit reaches the opening above the wall")
local previous = move.from
for _, step in ipairs(move.path) do
    assert(math.abs(step.x - previous.x) + math.abs(step.y - previous.y) == 1, "each step is orthogonal")
    assert(step.x ~= 4 or (step.y ~= 3 and step.y ~= 4), "a step cannot cross a wall")
    previous = step
end
assert(Grid.EnemyTargets(attacker, false)[1] == enemy, "the new position opens the shot")

deploy({}, 8)
assert(#Grid.EnemyTargets(attacker, true) == 0, "six cells is outside ranged reach")
attacker.melee = true
deploy({}, 4)
assert(#Grid.EnemyTargets(attacker, true) == 0, "two cells is outside melee reach")
assert(Grid.MoveTowardEnemy(attacker).to.x == 3, "melee advances to an adjacent cell")
assert(Grid.EnemyTargets(attacker, false)[1] == enemy, "adjacent melee attack is possible")

ally.isAlive = true
Grid.RegisterSpawn(ally)
assert(Grid.Position(ally).x ~= Grid.Position(attacker).x or Grid.Position(ally).y ~= Grid.Position(attacker).y,
    "a revived unit returns to a free cell when its former cell is occupied")

Grid.Init(nil, formation)
assert(Grid.EnemyTargets(attacker, false) == nil, "ordinary battles use their original target pool")
print("battle grid: range, terrain, line of sight, movement and reset passed")

local Runtime = require("runtime.browser_battle_runtime")
local Formation = require("modules.battle_formation")
local Skill = require("modules.battle_skill")
local HeroData = require("config.hero_data")
local EnemyData = require("config.enemy_data")

local function startSkillTest(heroId, actorPoint, enemyPoints, terrain)
    local enemies = {}
    for i = 1, #enemyPoints do
        enemies[i] = EnemyData.ConvertToHeroData(910003)
        enemies[i].wpType = i
    end
    Runtime.init({
        teamLeft = { HeroData.ConvertToHeroData(heroId, 5, 5) },
        teamRight = enemies,
        battleGrid = { left = { actorPoint }, right = enemyPoints, walls = terrain },
        seedArray = { 101001, 362436069, 521288629, 88675123 },
    })
    local left, right = Formation.GetTeams()
    return left[1], right
end

local archer, targets = startSkillTest(900008, { x = 1, y = 2 }, { { x = 7, y = 2 } }, {})
local basic = archer.skillData.skillInstances[80005011]
local doubleShot = archer.skillData.skillInstances[80005013]
assert(Skill.DescribeGridAttack(archer, basic) == 5 and Skill.DescribeGridAttack(archer, doubleShot) == 6)
assert(#Skill.GetGridEnemyTargets(archer, basic) == 0, "six cells is outside basic shooting range")
assert(Skill.GetGridEnemyTargets(archer, doubleShot)[1] == targets[1], "Double Shot has its own six-cell reach")
assert(#Skill.SelectRandomAliveEnemies(archer, 2, basic) == 0, "random retarget never falls back across the board")
assert(Skill.SelectLowestHpEnemy(archer, basic) == nil, "lowest HP retarget also requires a reachable target")
assert(Skill.CanBasicAttackTarget(archer, targets[1], doubleShot), "a weapon attack can inherit its enclosing skill's reach")

local Ranger = require("skills.ranger_build_passives")
local rain = Skill.CreateSkillInstance(80005109, Skill.GetSkillConfig(80005109))
assert(Ranger.PerformArrowRain(archer, rain) == 0, "Arrow Rain cannot retarget enemies outside its reach")

archer = startSkillTest(900008, { x = 1, y = 2 }, { { x = 8, y = 2 } }, {})
assert(#Skill.MoveIntoBasicAttackRange(archer).path == 2, "mobile units can advance two squares")
archer = startSkillTest(900008, { x = 1, y = 2 }, { { x = 8, y = 2 } }, {})
require("skills.battle_skill_status").ApplySlow(archer, 2, archer)
assert(#Skill.MoveIntoBasicAttackRange(archer).path == 1, "Slow reduces movement to one square")

local warlock
warlock, targets = startSkillTest(900004, { x = 1, y = 2 }, {
    { x = 4, y = 2 }, { x = 6, y = 2 }, { x = 4, y = 4 }, { x = 8, y = 5 },
}, { { x = 5, y = 2 } })
local chain = warlock.skillData.skillInstances[80009003]
assert(Skill.GetGridEnemyTargets(warlock, chain)[1] == targets[1], "the initial target has a clear casting line")
local timeline = require("config.skill.skill_80009003").BuildTimeline(warlock, { targets[1] }, chain)
local hits = {}
for _, frame in ipairs(timeline) do
    if frame.op == "chain_damage" then hits[#hits + 1] = frame.target end
end
assert(#hits == 2 and hits[1] == targets[1] and hits[2] == targets[3], "chain jumps stop at walls and at three cells")
local cross = Skill.ExpandAreaTargets(targets[1], { includeRow = true, includeColumn = true })
assert(#cross == 2 and cross[2] == targets[3], "the nova cross is limited by walls and its two-cell radius")
assert(#Skill.ExpandAreaTargets(targets[1], { gridAdjacent = true }) == 1, "adjacent splash does not reach the two-cell target")
assert(Grid.IsBehindFrontline(targets[1]) == false and Grid.IsBehindFrontline(targets[2]) == true,
    "the current grid position determines which living targets are behind the front")
print("battle grid: real Ranger and Warlock targeting, spell propagation, and splash passed")

archer, targets = startSkillTest(900008, { x = 2, y = 2 }, { { x = 3, y = 2 }, { x = 6, y = 2 } }, {})
assert(Skill.GetGridAttackRollMode(archer, 80005011) == "disadv", "a nearby enemy threatens even a distant shot")
local threatenedShot = Skill.ResolveScaledDamage(archer, targets[2], { skill = archer.skillData.skillInstances[80005011] })
assert(#threatenedShot.hit.raw == 2 and threatenedShot.hit.roll == math.min(table.unpack(threatenedShot.hit.raw)),
    "Ranged disadvantage rolls two d20s and uses the lower die")
assert(Skill.GetGridAttackRollMode(archer, 80005011, "adv") == "normal", "advantage and disadvantage cancel")
require("skills.battle_skill_status").ApplyFreeze(targets[1], 1, 0, archer)
assert(Skill.GetGridAttackRollMode(archer, 80005011) == "normal", "an incapacitated enemy does not threaten ranged attacks")

local monk, opponents = startSkillTest(900001, { x = 1, y = 2 }, { { x = 5, y = 2 } }, {})
Grid.BeginTurn(monk, 2)
assert(#Skill.MoveIntoBasicAttackRange(monk).path == 2, "ordinary movement spends the full budget")
assert(not Grid.Approach(monk, opponents[1], 2, true), "Shadow Step cannot spend the same budget twice")
Grid.EndTurn(monk)
Grid.BeginTurn(monk, 2)
assert(Grid.Approach(monk, opponents[1], 2, true), "movement is restored on the next turn")
Grid.EndTurn(monk)

local Feats = require("config.tables.feats")
local HeroBuild = require("modules.hero_build")
local featIds = Feats.Ids

local function checkFirstTurn(featId, expectedAttacks)
    local fighter = HeroData.ConvertToHeroData(900005, 2, 1, { buildFeatIds = { featId } })
    Runtime.init({
        teamLeft = { fighter },
        teamRight = { EnemyData.ConvertToHeroData(910008) },
        battleGrid = { left = { { x = 2, y = 2 } }, right = { { x = 5, y = 2 } } },
        seedArray = { 101001, 362436069, 521288629, 88675123 },
    })
    local left, right = Formation.GetTeams()
    right[1].hp, right[1].maxHp = 100, 100
    local fighterId = tostring(left[1].instanceId)
    local moves, attacks, ended = 0, 0, false
    for _ = 1, 300 do
        for _, event in ipairs(Runtime.tick(80)) do
            if tostring(event.payload.heroId) == fighterId and not ended then
                if event.type == "GridUnitMoved" then
                    moves = moves + 1
                    assert(#event.payload.path == 2, "the fighter closes to melee range")
                elseif event.type == "SkillCastStarted" then
                    assert(moves == 1, "the attack follows exactly one movement")
                    attacks = attacks + 1
                elseif event.type == "TurnEnded" then
                    ended = true
                end
            end
        end
        if ended then break end
    end
    assert(ended and moves == 1 and attacks == expectedAttacks,
        string.format("Build with feat %d should move once and attack %d times, got %d", featId, expectedAttacks, attacks))
end

checkFirstTurn(featIds.b_fighter_second_wind_plus, 1)
checkFirstTurn(featIds.b_fighter_combo_basic, 2)

local function build(classId, level, ...)
    return { class = classId, level = level, buildState = HeroBuild.CompileBuild(classId, level, { ... }) }
end

for _, classId in ipairs({ 2, 3, 4, 5, 10 }) do
    assert(Skill.GetGridMovementBudget({ class = classId, level = 10 }) == 2)
    assert(Skill.GetGridBasicAttackCount({ class = classId, level = 10 }) == 1)
end
assert(Skill.GetGridMovementBudget(build(3, 2, featIds.b_monk_combo_shadow_step)) == 2)
assert(Skill.GetGridBasicAttackCount(build(3, 2, featIds.b_monk_mobility)) == 1)
assert(Skill.GetGridBasicAttackCount(build(4, 2, featIds.b_paladin_combo_basic)) == 2)
assert(Skill.GetGridBasicAttackCount(build(5, 6, featIds.b_ranger_extra_attack)) == 2)
local barbarian = build(10, 7, featIds.b_barbarian_mobility, featIds.b_barbarian_extra_attack)
assert(Skill.GetGridMovementBudget(barbarian) == 3)
assert(Skill.GetGridBasicAttackCount(barbarian) == 2)

local function hasLevelOption(classId, level, expectedFeatId)
    assert(expectedFeatId)
    for _, feat in ipairs(Feats.GetFeatsByLevel(classId, level)) do
        if feat.id == expectedFeatId then return true end
    end
    return false
end
assert(hasLevelOption(3, 2, featIds.b_monk_mobility))
assert(hasLevelOption(5, 6, featIds.b_ranger_extra_attack))
assert(hasLevelOption(10, 4, featIds.b_barbarian_mobility))
assert(hasLevelOption(10, 6, featIds.b_barbarian_extra_attack))

local FeatPicker = require("roguelike.feat_picker")
local trainee = HeroData.CreateClassUnit(3, { rosterId = 1, level = 1, teamState = "active" })
local training = { ownedUnits = { trainee }, partyLevel = 1, partyLevelOwed = 1 }
assert(Skill.GetGridMovementBudget(trainee) == 2)
local mobilityOption
for index, option in ipairs(assert(FeatPicker.BeginSession(training)).options) do
    if option.featId == featIds.b_monk_mobility then mobilityOption = index end
end
assert(mobilityOption and FeatPicker.Pick(training, mobilityOption), "mobility is selectable in the level-up flow")
assert(Skill.GetGridMovementBudget(trainee) == 3, "the picked feat is applied when the build is refreshed")

monk = startSkillTest(900001, { x = 1, y = 2 }, { { x = 5, y = 2 } }, {})
monk.buildState = HeroBuild.CompileBuild(3, 2, { featIds.b_monk_mobility })
Grid.BeginTurn(monk, Skill.GetGridMovementBudget(monk))
local sprint = assert(Skill.MoveIntoBasicAttackRange(monk))
assert(#sprint.path == 3 and sprint.to.x == 4 and sprint.to.y == 2, "the monk can actually spend three movement points")
Grid.EndTurn(monk)
require("skills.battle_skill_status").ApplySlow(monk, 2, monk)
assert(Skill.GetGridMovementBudget(monk) == 1, "three movement points round down to one while slowed")
print("battle grid: 5e movement, attack economy, and feat progression checks passed")
