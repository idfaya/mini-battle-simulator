local BattleGrid = {}

local width, height = 8, 6
local directions = { { 1, 0 }, { 0, -1 }, { 0, 1 }, { -1, 0 } }
local positions, walls, wallList, units, occupied
local formation, entrySide
local movingUnit, movementRemaining
local heldPositions

local function cell(x, y)
    return (y - 1) * width + x
end

local function alive(unit)
    return unit.isAlive and not unit.isDead and unit.hp > 0
end

local function distance(a, b)
    return math.abs(a.x - b.x) + math.abs(a.y - b.y)
end

local function refreshOccupied(excluded)
    occupied = {}
    for _, unit in ipairs(units) do
        local position = positions[unit.instanceId]
        if unit ~= excluded and position and alive(unit) then
            occupied[cell(position.x, position.y)] = unit
        end
    end
end

local function fromFormationEdge(side, column, row)
    if side == "east" then return { x = width + 1 - column, y = row } end
    if side == "north" then return { x = row, y = column } end
    if side == "south" then return { x = row, y = height + 1 - column } end
    return { x = column, y = row }
end

local oppositeSide = { west = "east", east = "west", north = "south", south = "north" }
local function formationSide(unit)
    return unit.isLeft and entrySide or oppositeSide[entrySide]
end

local function formationPoint(unit, index)
    local slot = unit.wpType or index
    local side = formationSide(unit)
    local row = ({ 2, 3, 5 })[(slot - 1) % 3 + 1]
    return fromFormationEdge(side, slot <= 3 and 2 or 1, row)
end

function BattleGrid.ValidateDeployment(deployment, count, side)
    if type(deployment) ~= "table" or #deployment ~= count then
        return false, "请选择每名存活英雄的站位"
    end
    local seen = {}
    for _, point in ipairs(deployment) do
        if type(point) ~= "table" or type(point.x) ~= "number" or type(point.y) ~= "number"
            or point.x % 1 ~= 0 or point.y % 1 ~= 0 or point.x < 1 or point.x > width
            or point.y < 1 or point.y > height then
            return false, "站位须在我方部署区内"
        end
        local depth = side == "east" and width + 1 - point.x
            or side == "north" and point.y or side == "south" and height + 1 - point.y or point.x
        if depth > 2 then
            return false, "站位须在我方部署区内"
        end
        local key = cell(point.x, point.y)
        if seen[key] then
            return false, "部署格不能重复占用"
        end
        seen[key] = true
    end
    return true
end

function BattleGrid.Init(layout, battleFormation)
    positions, walls, wallList, units, occupied, formation = nil, nil, nil, nil, nil, nil
    movingUnit, movementRemaining = nil, nil
    heldPositions = {}
    if not layout then
        return
    end
    formation = battleFormation
    entrySide = oppositeSide[layout.entrySide] and layout.entrySide or "west"
    positions, walls = {}, {}
    units = formation.GetAllHeroes()
    wallList = layout.walls or {}
    for _, wall in ipairs(wallList) do
        walls[cell(wall.x, wall.y)] = true
    end
    local left, right = formation.GetTeams()
    for index, unit in ipairs(left) do
        positions[unit.instanceId] = layout.left and layout.left[index] or formationPoint(unit, index)
    end
    for index, unit in ipairs(right) do
        positions[unit.instanceId] = layout.right and layout.right[index] or formationPoint(unit, index)
        if layout.holdRight and layout.holdRight[index] then heldPositions[unit.instanceId] = true end
    end
end

function BattleGrid.Terrain()
    return positions and wallList
end

function BattleGrid.RegisterSpawn(unit)
    if not positions then
        return
    end
    local existing = positions[unit.instanceId]
    refreshOccupied(unit)
    local preferred = existing or formationPoint(unit, 1)
    local function assign(x, y)
        local key = cell(x, y)
        if not walls[key] and not occupied[key] then
            positions[unit.instanceId] = { x = x, y = y }
            if not existing then units[#units + 1] = unit end
            return true
        end
        return false
    end
    if assign(preferred.x, preferred.y) then
        return
    end
    local side = formationSide(unit)
    local vertical = side == "north" or side == "south"
    for column = 1, (vertical and height or width) do
        for row = 1, (vertical and width or height) do
            local point = fromFormationEdge(side, column, row)
            if assign(point.x, point.y) then
                return
            end
        end
    end
end

function BattleGrid.Position(unit)
    return positions and unit and positions[unit.instanceId]
end

function BattleGrid.IsHoldingPosition(unit)
    return heldPositions and heldPositions[unit.instanceId] == true
end

function BattleGrid.Distance(first, second)
    local origin = BattleGrid.Position(first)
    local destination = BattleGrid.Position(second)
    return origin and destination and distance(origin, destination) or nil
end

-- Walk the cells crossed by the center-to-center ray, ignoring its endpoints.
local function hasSight(origin, target, unit, ignoreUnits)
    local x, y = origin.x, origin.y
    local dx, dy = math.abs(target.x - x), math.abs(target.y - y)
    local sx, sy = target.x > x and 1 or -1, target.y > y and 1 or -1
    local ix, iy = 0, 0
    while ix < dx or iy < dy do
        local crossX, crossY = (2 * ix + 1) * dy, (2 * iy + 1) * dx
        if crossX <= crossY then
            x, ix = x + sx, ix + 1
        end
        if crossY <= crossX then
            y, iy = y + sy, iy + 1
        end
        if x == target.x and y == target.y then
            return true
        end
        local key = cell(x, y)
        if walls[key] or (not ignoreUnits and occupied[key] and occupied[key] ~= unit) then
            return false
        end
    end
    return true
end

local function canAttack(origin, target, unit, range, ignoreUnits)
    return distance(origin, target) <= range and hasSight(origin, target, unit, ignoreUnits)
end

function BattleGrid.BasicAttackRange(unit)
    return formation.IsMeleeHero(unit) and 1 or 5
end

function BattleGrid.CanReach(first, second, range, ignoreUnits)
    local origin = BattleGrid.Position(first)
    if not origin then return nil end
    local target = BattleGrid.Position(second)
    if not target or distance(origin, target) > range then return false end
    if not ignoreUnits then refreshOccupied() end
    return hasSight(origin, target, first, ignoreUnits)
end

function BattleGrid.InArea(anchorUnit, unit, includeRow, includeColumn, radius)
    local anchor = BattleGrid.Position(anchorUnit)
    if not anchor then return nil end
    local point = BattleGrid.Position(unit)
    if not point then return false end
    local vertical = entrySide == "north" or entrySide == "south"
    local sameDepth = (vertical and point.y == anchor.y) or (not vertical and point.x == anchor.x)
    local sameLane = (vertical and point.x == anchor.x) or (not vertical and point.y == anchor.y)
    return ((includeRow and sameDepth) or (includeColumn and sameLane))
        and canAttack(anchor, point, anchorUnit, radius, true)
end

function BattleGrid.IsBehindFrontline(unit)
    local point = BattleGrid.Position(unit)
    if not point then return nil end
    local side = formationSide(unit)
    local function depth(at)
        if side == "east" then return width + 1 - at.x end
        if side == "north" then return at.y end
        if side == "south" then return height + 1 - at.y end
        return at.x
    end
    for _, ally in ipairs(formation.GetFriendTeam(unit) or {}) do
        local allyPoint = BattleGrid.Position(ally)
        if allyPoint and alive(ally) and depth(allyPoint) > depth(point) then return true end
    end
    return false
end

function BattleGrid.CanChain(from, to)
    return BattleGrid.CanReach(from, to, 3, true)
end

function BattleGrid.EnemyTargets(unit, ignoreUnits, range)
    local origin = BattleGrid.Position(unit)
    if not origin then
        return nil
    end
    refreshOccupied()
    range = range or BattleGrid.BasicAttackRange(unit)
    local targets = {}
    for _, enemy in ipairs(formation.GetEnemyTeam(unit)) do
        local target = BattleGrid.Position(enemy)
        if target and alive(enemy) and canAttack(origin, target, unit, range, ignoreUnits) then
            targets[#targets + 1] = enemy
        end
    end
    table.sort(targets, function(a, b)
        local first = distance(origin, BattleGrid.Position(a))
        local second = distance(origin, BattleGrid.Position(b))
        return first < second or (first == second and a.instanceId < b.instanceId)
    end)
    return targets
end

local function findAttackStep(unit, origin, enemies, range, ignoreUnits, moveLimit, searchLimit)
    local queue = { { x = origin.x, y = origin.y, steps = 0 } }
    local seen = { [cell(origin.x, origin.y)] = true }
    local head = 1
    while head <= #queue do
        local current = queue[head]
        head = head + 1
        if current.steps > 0 then
            for _, enemy in ipairs(enemies) do
                if canAttack(current, enemy, unit, range, ignoreUnits) then
                    local path = current.advance
                    return { from = origin, to = path[#path], path = path }
                end
            end
        end
        for _, direction in ipairs(directions) do
            local x, y = current.x + direction[1], current.y + direction[2]
            if current.steps < searchLimit and x >= 1 and x <= width and y >= 1 and y <= height then
                local key = cell(x, y)
                if not seen[key] and not walls[key] and not occupied[key] then
                    seen[key] = true
                    local nextStep = { x = x, y = y, steps = current.steps + 1, advance = current.advance }
                    if nextStep.steps <= moveLimit then
                        local advance = {}
                        for i, step in ipairs(current.advance or {}) do advance[i] = step end
                        advance[#advance + 1] = { x = x, y = y }
                        nextStep.advance = advance
                    end
                    queue[#queue + 1] = nextStep
                end
            end
        end
    end
    return nil
end

function BattleGrid.BeginTurn(unit, movement)
    if not BattleGrid.Position(unit) then return end
    movingUnit, movementRemaining = unit, movement
end

function BattleGrid.EndTurn(unit)
    if movingUnit == unit then movingUnit, movementRemaining = nil, nil end
end

local function availableMovement(unit, limit)
    if BattleGrid.IsHoldingPosition(unit) then return 0 end
    return movingUnit and movingUnit == unit and math.min(limit, movementRemaining) or limit
end

local function commitMovement(unit, move)
    if not move then return end
    positions[unit.instanceId] = move.to
    if movingUnit == unit then movementRemaining = movementRemaining - #move.path end
end

function BattleGrid.MoveTowardEnemy(unit, range, ignoreUnits, moveLimit)
    local origin = BattleGrid.Position(unit)
    moveLimit = availableMovement(unit, moveLimit or 2)
    if not origin or moveLimit <= 0 then return nil end
    refreshOccupied()
    local enemies = {}
    for _, enemy in ipairs(formation.GetEnemyTeam(unit)) do
        if alive(enemy) and BattleGrid.Position(enemy) then
            enemies[#enemies + 1] = BattleGrid.Position(enemy)
        end
    end
    local move = findAttackStep(unit, origin, enemies, range or BattleGrid.BasicAttackRange(unit),
        ignoreUnits, moveLimit, width * height)
    commitMovement(unit, move)
    return move
end

function BattleGrid.Approach(unit, target, steps, commit)
    steps = availableMovement(unit, steps)
    local origin, destination = BattleGrid.Position(unit), BattleGrid.Position(target)
    if not origin or not destination or not alive(target) or distance(origin, destination) <= 1
        or distance(origin, destination) > steps + 1 then return nil end
    refreshOccupied()
    local move = findAttackStep(unit, origin, { destination }, 1, false, steps, steps)
    if commit then commitMovement(unit, move) end
    return move
end

return BattleGrid
