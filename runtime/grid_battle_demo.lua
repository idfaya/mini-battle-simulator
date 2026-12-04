local Runtime = require("runtime.browser_battle_runtime")
local HeroData = require("config.hero_data")
local EnemyData = require("config.enemy_data")

local Demo = {}
local heroIds = { 900005, 900006, 900008, 900007 }
local enemyIds = { 910003, 910004, 910008 }
local walls = { { x = 4, y = 3 }, { x = 4, y = 4 } }
local presets = {
    rally = { { x = 2, y = 2 }, { x = 2, y = 1 }, { x = 1, y = 1 }, { x = 1, y = 2 } },
    flank = { { x = 2, y = 2 }, { x = 2, y = 5 }, { x = 1, y = 6 }, { x = 1, y = 2 } },
}
local finished

local function readDeployment(deployment)
    assert(type(deployment) == "table" and #deployment == #heroIds, "请选择四名英雄的站位")
    local occupied = {}
    local result = {}
    for index, entry in ipairs(deployment) do
        assert(type(entry) == "table", "站位须在部署区内")
        local x, y = entry.x, entry.y
        assert(type(x) == "number" and type(y) == "number"
            and x % 1 == 0 and y % 1 == 0 and x >= 1 and x <= 2 and y >= 1 and y <= 6, "站位须在部署区内")
        local key = (y - 1) * 2 + x
        assert(not occupied[key], "部署格不能重复占用")
        occupied[key] = true
        result[index] = { x = x, y = y }
    end
    return result
end

function Demo.Setup()
    return { walls = walls, presets = presets }
end

function Demo.Start(deployment)
    local left = readDeployment(deployment)
    local heroes, enemies = {}, {}
    for index, id in ipairs(heroIds) do
        heroes[index] = HeroData.ConvertToHeroData(id, 2, 5)
        heroes[index].wpType = ({ 1, 2, 4, 5 })[index]
    end
    for index, id in ipairs(enemyIds) do
        enemies[index] = EnemyData.ConvertToHeroData(id)
        enemies[index].wpType = ({ 1, 2, 4 })[index]
    end
    finished = nil
    return Runtime.init({
        teamLeft = heroes,
        teamRight = enemies,
        level = 2,
        battleGrid = {
            walls = walls,
            left = left,
            right = { { x = 6, y = 2 }, { x = 6, y = 5 }, { x = 8, y = 2 } },
        },
        seedArray = { 101001, 362436069, 521288629, 88675123 },
    })
end

function Demo.Tick()
    local events = finished and {} or Runtime.tick(80)
    local snapshot = Runtime.getSnapshot()
    if not finished and not snapshot.result and snapshot.round >= 25 then
        finished = { winner = "draw", reason = "24 轮内未分胜负" }
    end
    snapshot.result = finished or snapshot.result
    return { events = events, snapshot = snapshot }
end

function Demo.Preview(deployment)
    local initial = Demo.Start(deployment)
    local steps = {}
    for _ = 1, 400 do
        local update = Demo.Tick()
        if update.snapshot.round > 1 then
            break
        end
        for _, event in ipairs(update.events) do
            if event.type == "GridUnitMoved" or event.type == "SkillCastStarted" then
                steps[#steps + 1] = event
            end
        end
        if update.snapshot.result then
            break
        end
    end
    return { events = steps, initial = initial }
end

return Demo
