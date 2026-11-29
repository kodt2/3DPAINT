FROM mcr.microsoft.com/dotnet/sdk:10.0 AS build
WORKDIR /src
# No per-service global.json (step 5.0): the sdk:10.0 image tag is the pin
# for the Docker build; host builds are pinned by the repo-root global.json.
COPY ["Gateway.csproj", "./"]
RUN dotnet restore
COPY . .
RUN dotnet publish -c Release -o /app/publish /p:UseAppHost=false

FROM mcr.microsoft.com/dotnet/aspnet:10.0
WORKDIR /app
COPY --from=build /app/publish .
ENV ASPNETCORE_URLS=http://+:8080
EXPOSE 8080
ENTRYPOINT ["dotnet", "Gateway.dll"]
